(() => {
  'use strict';
  const $=id=>document.getElementById(id);
  const DICT='narou-reader-speech-dictionary';
  const META='narou-reader-cloud-baselines-v1';
  const OWNER='narou-reader-cloud-owner-v1';
  const FIXED=new Set([DICT,'narou-reader-settings','narou-reader-history','narou-reader-last-episode-url','narou-reader-new-episodes-v1']);
  const allowed=k=>FIXED.has(k)||/^narou-reader-(latest-)?(page|scroll):/.test(k);
  const keys=()=>Array.from({length:localStorage.length},(_,i)=>localStorage.key(i)).filter(k=>k&&allowed(k));
  let db,auth,api,uid=null,baseline={},remoteKnown=false,booted=false,busy=false,timer=null;
  const dirty=new Set(),conflicts=new Map();
  function status(s){$('cloudStatus').textContent=s;$('cloudConflict').hidden=!conflicts.size;}
  function gate(s){$('cloudGateStatus').textContent=s;}
  function valid(k,v){
    if(typeof v!=='string'||v.length>180000)return false;
    if(k===DICT){try{return Array.isArray(JSON.parse(v))&&JSON.parse(v).every(x=>typeof x?.from==='string'&&!!x.from.trim()&&typeof x?.to==='string'&&!!x.to.trim());}catch{return false;}}
    if(k==='narou-reader-last-episode-url')return /^https:\/\/ncode\.syosetu\.com\/n[0-9a-z]+\/\d+\/?$/i.test(v);
    if(/^narou-reader-(latest-)?(page|scroll):/.test(k))return v.trim()!==''&&Number.isFinite(Number(v))&&Number(v)>=0;
    try{const x=JSON.parse(v);return k==='narou-reader-history'?Array.isArray(x):!!x&&typeof x==='object'&&!Array.isArray(x);}catch{return false;}
  }
  const dictEmpty=v=>v===null||v==='[]';
  function readBase(){try{const m=JSON.parse(localStorage.getItem(META)||'{}');return m.uid===uid&&m.values&&typeof m.values==='object'?m.values:{};}catch{return {};}}
  function saveBase(){localStorage.setItem(META,JSON.stringify({uid,values:baseline}));}
  const known=k=>Object.prototype.hasOwnProperty.call(baseline,k);
  function setLocal(k,v){
    const old=localStorage.getItem(k);
    if(k===DICT&&old&&old!=='[]'&&old!==v)localStorage.setItem('narou-reader-speech-dictionary-backup-v1',old);
    localStorage.setItem(k,v);
  }
  function remember(k,v){baseline[k]=v;saveBase();}
  function ref(k){return api.doc(db,'users',uid,'readerData',encodeURIComponent(k));}
  function schedule(){clearTimeout(timer);timer=setTimeout(()=>flush(),2200);}
  window.readerCloud={queue(k){if(!allowed(k))return;dirty.add(k);if(remoteKnown&&!conflicts.has(k)){if(!known(k))remember(k,null);status('端末に保存済み・クラウド保存待ち');schedule();}}};
  function markConflict(k,local,remote){conflicts.set(k,{local,remote});dirty.delete(k);}
  function reconcile(k,local,remote){
    // Server read must have succeeded; null is a proven missing document.
    if(remote===null){
      if(local!==null&&valid(k,local)){
        if(known(k)&&baseline[k]!==null){markConflict(k,local,null);return;}
        remember(k,null);dirty.add(k);
      }else remember(k,null);
      return;
    }
    if(!valid(k,remote)){markConflict(k,local,remote);return;}
    if(local===remote){remember(k,remote);return;}
    if(local===null||(k===DICT&&dictEmpty(local)&&!dictEmpty(remote))){
      setLocal(k,remote);remember(k,remote);return;
    }
    if(known(k)&&local===baseline[k]){
      setLocal(k,remote);remember(k,remote);return;
    }
    if(known(k)&&remote===baseline[k]&&valid(k,local)){
      dirty.add(k);return;
    }
    // Preserve both versions when no common ancestor, or both changed.
    markConflict(k,local,remote);
  }
  async function hydrate(){
    const snap=await api.getDocsFromServer(api.collection(db,'users',uid,'readerData'));
    const remote=new Map();
    for(const d of snap.docs){const x=d.data();if(typeof x.key==='string'&&allowed(x.key)&&typeof x.value==='string'&&d.id===encodeURIComponent(x.key))remote.set(x.key,x.value);}
    baseline=readBase(); dirty.clear(); conflicts.clear();
    for(const k of new Set([...keys(),...remote.keys()]))reconcile(k,localStorage.getItem(k),remote.get(k)??null);
    remoteKnown=true;
    localStorage.setItem(OWNER,uid);
    status(conflicts.size?'クラウド確認済み・競合 '+conflicts.size+' 件（両方保持）':'クラウドに接続済み');
  }
  async function upload(k,forceRemote){
    const value=localStorage.getItem(k);
    if(value===null||!valid(k,value)||!known(k)){markConflict(k,value,known(k)?baseline[k]:null);return;}
    const expected=forceRemote===undefined?baseline[k]:forceRemote;
    const outcome=await api.runTransaction(db,async tx=>{
      const target=ref(k),snap=await tx.get(target);
      const remote=snap.exists()?snap.data().value:null;
      if(remote===value)return {ok:true};
      if(remote!==expected)return {ok:false,remote};
      if(k===DICT&&dictEmpty(value)&&!dictEmpty(remote)&&forceRemote===undefined)return {ok:false,remote};
      if(k===DICT&&remote!==null&&remote!=='[]'){
        const backup=api.doc(api.collection(db,'users',uid,'dictionaryBackups'));
        tx.set(backup,{key:k,value:remote,updatedAt:api.serverTimestamp()});
      }
      tx.set(target,{key:k,value,updatedAt:api.serverTimestamp()});
      return {ok:true};
    });
    if(outcome.ok){
      remember(k,value);conflicts.delete(k);
      if(localStorage.getItem(k)===value)dirty.delete(k);else dirty.add(k);
    }else markConflict(k,value,outcome.remote);
  }
  async function flush(){
    if(!remoteKnown||busy||!auth?.currentUser||auth.currentUser.uid!==uid)return;
    busy=true;
    try{
      // Changes made while a request is in flight remain dirty.
      for(const k of [...dirty])if(!conflicts.has(k))await upload(k);
      status(conflicts.size?'競合 '+conflicts.size+' 件：両方のデータを保持中':dirty.size?'未同期の変更あり':'クラウド保存済み');
      if(dirty.size&&!conflicts.size)schedule();
    }catch(e){
      console.warn('Cloud write deferred',e);
      status('クラウド未同期・端末には保存済み。通信復帰後に再試行します。');
    }finally{busy=false;}
  }
  function startApp(){
    if(booted)return;booted=true;
    document.body.classList.remove('cloud-locked');
    const s=document.createElement('script');s.src='/app-v093.js';document.body.append(s);
    if(remoteKnown)schedule();else status('端末のみ・クラウド未同期');
  }
  function fail(e){
    console.warn('Cloud initialization',e);
    gate('接続または認証を確認できませんでした。データは上書きしていません。');
    $('cloudRetry').hidden=false;
    $('cloudOffline').hidden=!localStorage.getItem(OWNER);
  }
  $('cloudRetry').onclick=()=>location.reload();
  $('cloudOffline').onclick=()=>{if(localStorage.getItem(OWNER)){remoteKnown=false;startApp();}};
  $('cloudSync').onclick=async()=>{if(busy){status('保存中です。完了後にもう一度押してください。');return;}await flush();location.reload();};
  $('cloudSignOut').onclick=async()=>{
    if(!auth){location.reload();return;}
    await flush();
    if((dirty.size||conflicts.size)&&!confirm('未同期のデータがあります。端末データを保持したままログアウトしますか？'))return;
    await api.signOut(auth);
    // Keep the cache for the sole authorized owner, but remove offline-login permission.
    localStorage.removeItem(OWNER);location.reload();
  };
  $('cloudConflict').onclick=async()=>{
    if(busy||!remoteKnown)return;
    const first=conflicts.entries().next().value;if(!first)return;
    const [k,c]=first;
    const local=localStorage.getItem(k);
    const choice=prompt('競合：'+k+'\n端末・クラウドの両方を保持中です。\n1=クラウドを使用、2=端末をクラウドへ保存、キャンセル=保留');
    if(choice==='1'&&c.remote!==null&&valid(k,c.remote)){
      // Keep the entire displaced record separately before applying.
      localStorage.setItem('narou-reader-cloud-conflict-backup:'+k,local??'');
      setLocal(k,c.remote);remember(k,c.remote);conflicts.delete(k);dirty.delete(k);location.reload();
    }else if(choice==='2'&&local!==null&&valid(k,local)&&confirm('端末版でクラウドを更新しますか？')){
      try{remember(k,c.remote);dirty.add(k);await upload(k,c.remote);location.reload();}catch(e){status('保存できませんでした。両方を保持しています。');}
    }
  };
  window.addEventListener('online',()=>{if(remoteKnown)flush();else if(!booted)location.reload();});
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'&&remoteKnown)flush();});
  setInterval(()=>{if(dirty.size&&remoteKnown)flush();},60000);
  async function init(){
    try{
      const sdk='https://www.gstatic.com/firebasejs/13.4.0/';
      const [app,authApi,store]=await Promise.all([import(sdk+'firebase-app.js'),import(sdk+'firebase-auth.js'),import(sdk+'firebase-firestore.js')]);
      const response=await fetch('/__/firebase/init.json',{cache:'no-store'});
      if(!response.ok)throw Error('Firebase configuration unavailable');
      const config=await response.json();
      if(config.projectId!=='narou-reader-fct')throw Error('Unexpected project');
      const instance=app.initializeApp(config);
      auth=authApi.getAuth(instance);db=store.getFirestore(instance);api={...authApi,...store};
      await api.setPersistence(auth,api.browserLocalPersistence);
      $('cloudLogin').onsubmit=async event=>{
        event.preventDefault();gate('ログインしています…');
        try{await api.signInWithEmailAndPassword(auth,$('cloudEmail').value.trim(),$('cloudPassword').value);}
        catch(e){gate('ログインできませんでした。メールアドレスとパスワードを確認してください。');}
        finally{$('cloudPassword').value='';}
      };
      api.onAuthStateChanged(auth,async user=>{
        if(booted)return;
        if(!user){$('cloudLogin').hidden=false;gate('メールアドレスとパスワードでログイン');return;}
        $('cloudLogin').hidden=true;uid=user.uid;gate('クラウドの保存データを確認しています…');
        try{await hydrate();startApp();}
        catch(e){fail(e);if(localStorage.getItem(OWNER)!==uid)$('cloudOffline').hidden=true;}
      },fail);
    }catch(e){fail(e);}
  }
  init();
})();