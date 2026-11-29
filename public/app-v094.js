(() => {
  const $ = (id) => document.getElementById(id);
  function saveUserData(key,value) {
    const raw=String(value);
    if(localStorage.getItem(key)===raw)return;
    localStorage.setItem(key,raw);
    window.readerCloud?.queue(key);
  }
  const sample = 'https://ncode.syosetu.com/n3669fw/420/';
  const PROXY_URL = 'https://script.google.com/macros/s/AKfycbzl8FSa-voEdM825Ru66BjTtHXHnDU5g9wq69oURGvrthO0SAQahIlWHbYPQOltiAiQ/exec';
  const defaults = { fontSize: 19, lineHeight: 2.0, theme: 'paper', width: 720, writingMode: 'horizontal', speechRate: 1.0, speechVoice: '', speechAutoNext: true, speechBackgroundExperimental: false };
  const VERTICAL_FONT_SIZE = 18;
  const VERTICAL_LINE_HEIGHT = 1.6;
  let settings = loadJSON('narou-reader-settings', defaults);
  let data = null;
  let speaking = false;
  let speechSessionActive = false;
  let speechIndex = 0;
  let speechChunks = [];
  let speechDictionary = [];
  let speechVoices = [];
  let speechUtterance = null;
  let speechQuickResumeIndex = 0;
  let speechQuickDialogOpen = false;
  let speechWakeLock = null;
  let speechKeepAliveAudio = null;
  let speechWasInterruptedInBackground = false;
  let tocData = null;
  let tocMode = 'current';
  let tocLoadingPromise = null;
  let jsonpSerial = 0;
  let verticalPage = 1;
  let verticalPageCount = 1;
  let verticalPageStarts = [0]; // kept for backward compatibility; unused by logical pagination
  let verticalLogicalPages = [];
  let verticalLogicalMetrics = null;
  let pageMeasureTimer = null;
  let programmaticPageScrollUntil = 0;
  let touchStartX = null;
  let touchStartY = null;
  let touchStartedAt = 0;

  function loadJSON(key, fallback) { try { return { ...fallback, ...JSON.parse(localStorage.getItem(key) || '{}') }; } catch { return fallback; } }
  function validEpisodeUrl(value) { return /^https:\/\/ncode\.syosetu\.com\/n[0-9a-z]+\/\d+\/?$/i.test(value); }
  function absolute(href, base) { try { return href ? new URL(href, base).toString() : null; } catch { return null; } }
  function clean(text='') { return text.replace(/\u00a0/g,' ').replace(/[ \t]+\n/g,'\n').trim(); }

  function episodeInfoFromUrl(url) {
    try {
      const m = new URL(url).pathname.match(/^\/(n[0-9a-z]+)\/(\d+)\/?$/i);
      return m ? { ncode: m[1].toLowerCase(), episode: Number(m[2]) } : null;
    } catch { return null; }
  }

  function buildEpisodeUrl(sourceUrl, episode) {
    const info = episodeInfoFromUrl(sourceUrl);
    if (!info || !Number.isFinite(Number(episode)) || Number(episode) < 1) return null;
    return `https://ncode.syosetu.com/${info.ncode}/${Math.trunc(Number(episode))}/`;
  }

  function episodeCacheKey(url) {
    return `narou-reader-episode-cache:${url}`;
  }

  function saveEpisodeCache(ep) {
    try {
      const payload = {
        ...ep,
        cachedAt: Date.now()
      };
      localStorage.setItem(episodeCacheKey(ep.sourceUrl), JSON.stringify(payload));
    } catch {}
  }

  function loadEpisodeCache(url) {
    try {
      const cached = JSON.parse(localStorage.getItem(episodeCacheKey(url)) || 'null');
      if (!cached || !Array.isArray(cached.paragraphs) || !cached.paragraphs.length) return null;
      return cached;
    } catch {
      return null;
    }
  }


  const PREFETCH_AHEAD = 10;
  const PREFETCH_DB_NAME = 'narou-reader-cache';
  const PREFETCH_DB_VERSION = 1;
  const PREFETCH_STORE = 'episodes';
  let prefetchGeneration = 0;
  let prefetchDone = 0;
  let prefetchTarget = 0;

  function updatePrefetchStatus(done=prefetchDone, target=prefetchTarget || PREFETCH_AHEAD, state='') {
    const el = $('prefetchStatus');
    if (!el) return;
    el.textContent = `先読み ${done}/${target}${state ? ` ${state}` : ''}`;
  }

  function openEpisodeDb() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('IndexedDB unavailable'));
      const req = indexedDB.open(PREFETCH_DB_NAME, PREFETCH_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(PREFETCH_STORE)) {
          const store = db.createObjectStore(PREFETCH_STORE, { keyPath: 'sourceUrl' });
          store.createIndex('cachedAt', 'cachedAt');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    });
  }

  async function idbGetEpisode(url) {
    try {
      const db = await openEpisodeDb();
      const result = await new Promise((resolve, reject) => {
        const tx = db.transaction(PREFETCH_STORE, 'readonly');
        const req = tx.objectStore(PREFETCH_STORE).get(url);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
      db.close();
      return result;
    } catch { return null; }
  }

  async function idbPutEpisode(ep) {
    try {
      const db = await openEpisodeDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(PREFETCH_STORE, 'readwrite');
        tx.objectStore(PREFETCH_STORE).put({...ep, cachedAt: Date.now()});
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    } catch {}
  }

  async function idbTrim(limit=80) {
    try {
      const db = await openEpisodeDb();
      const items = await new Promise((resolve, reject) => {
        const tx = db.transaction(PREFETCH_STORE, 'readonly');
        const req = tx.objectStore(PREFETCH_STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      if (items.length > limit) {
        items.sort((a,b)=>(b.cachedAt||0)-(a.cachedAt||0));
        await new Promise((resolve, reject) => {
          const tx = db.transaction(PREFETCH_STORE, 'readwrite');
          const store = tx.objectStore(PREFETCH_STORE);
          for (const item of items.slice(limit)) store.delete(item.sourceUrl);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      }
      db.close();
    } catch {}
  }

  async function loadEpisodeFromAnyCache(url) {
    const idb = await idbGetEpisode(url);
    if (idb && Array.isArray(idb.paragraphs) && idb.paragraphs.length) return idb;
    const local = loadEpisodeCache(url);
    if (local) {
      idbPutEpisode(local);
      return local;
    }
    return null;
  }

  function isReaderVisible() {
    return !$('reader').classList.contains('hidden') && !!data;
  }

  async function startPrefetch(ep) {
    const info = episodeInfoFromUrl(ep?.sourceUrl);
    if (!info?.episode) return;

    const generation = ++prefetchGeneration;
    prefetchDone = 0;

    const maxEpisode = ep.total ? Number(ep.total) : info.episode + PREFETCH_AHEAD;
    const urls = [];
    for (let i=1; i<=PREFETCH_AHEAD; i++) {
      const no = info.episode + i;
      if (no > maxEpisode) break;
      const u = buildEpisodeUrl(ep.sourceUrl, no);
      if (u) urls.push(u);
    }
    prefetchTarget = urls.length;
    updatePrefetchStatus(0, prefetchTarget || PREFETCH_AHEAD, urls.length ? '…' : '✓');

    for (const url of urls) {
      if (generation !== prefetchGeneration) return;

      const cached = await loadEpisodeFromAnyCache(url);
      if (!cached) {
        try {
          const html = await fetchHtml(url, { mode: 'background' });
          const parsed = parseEpisode(html, url);
          await idbPutEpisode(parsed);
        } catch {
          // Background failure is intentionally silent with respect to the
          // reading screen. Keep the currently rendered episode untouched.
          updatePrefetchStatus(prefetchDone, prefetchTarget, '待機');
          return;
        }
        await new Promise(r => setTimeout(r, 250));
      }

      prefetchDone++;
      updatePrefetchStatus(prefetchDone, prefetchTarget, prefetchDone >= prefetchTarget ? '✓' : '…');
    }

    idbTrim(80);
  }

  const LAST_EPISODE_URL_KEY = 'narou-reader-last-episode-url';

  function saveLastEpisodeUrl(url) {
    if (validEpisodeUrl(url)) {
      try { saveUserData(LAST_EPISODE_URL_KEY, url); } catch {}
    }
  }

  function loadLastEpisodeUrl() {
    try {
      const url = localStorage.getItem(LAST_EPISODE_URL_KEY) || '';
      return validEpisodeUrl(url) ? url : '';
    } catch {
      return '';
    }
  }

  function syncHomeUrlToLastEpisode() {
    const input = $('episodeUrl');
    if (!input) return;
    const last = loadLastEpisodeUrl();
    if (last) input.value = last;
  }

  // New-release monitoring uses only the official work-metadata API.
  const NEW_KEY = 'narou-reader-new-episodes-v1';
  const NEW_INTERVAL = 60 * 60 * 1000;
  let newState = loadJSON(NEW_KEY, {enabled:false, works:{}});
  if (!newState.works || typeof newState.works !== 'object') newState.works = {};
  let newChecking = false, newToastTimer = null, latestMode = false, restoringPosition = false;
  function persistNew() { try { saveUserData(NEW_KEY, JSON.stringify(newState)); } catch {} }
  function getHistory() { try { const h=JSON.parse(localStorage.getItem('narou-reader-history') || '[]'); return Array.isArray(h)?h:[]; } catch {return [];} }
  function monitoredWorks() {
    const works = new Map();
    for (const item of getHistory()) {
      if (!validEpisodeUrl(item.url)) continue;
      const info=episodeInfoFromUrl(item.url);
      if (info && !works.has(info.ncode)) works.set(info.ncode, item.workTitle || info.ncode);
    }
    for (const [code,w] of Object.entries(newState.works)) {
      if (/^n[0-9a-z]+$/.test(code) && !works.has(code)) works.set(code,w.title||code);
    }
    if (!works.size) works.set('n3669fw','ヘルモード');
    return [...works].slice(0,20);
  }
  function newWork(code) { return newState.works[code]; }
  function unreadCount(w) {return w && Number.isInteger(w.readThrough) ? Math.max(0,(w.latest||0)-w.readThrough) : 0;}
  function totalUnread() {return Object.values(newState.works).reduce((sum,w)=>sum+unreadCount(w),0);}
  function requestNovelMetadata(code) {
    return new Promise((resolve,reject)=>{
      const callback=`narouNew${Date.now()}_${jsonpSerial++}`;
      const script=document.createElement('script'); let done=false;
      const finish=(error,value)=>{
        if(done)return; done=true; clearTimeout(timer); delete window[callback]; script.remove();
        error?reject(error):resolve(value);
      };
      const timer=setTimeout(()=>finish(new Error('timeout')),10000);
      window[callback]=payload=>{
        const row=Array.isArray(payload)&&payload.find(x=>String(x?.ncode||'').toLowerCase()===code);
        const count=Number(row?.general_all_no);
        if(!row||!Number.isSafeInteger(count)||count<1) return finish(new Error('invalid metadata'));
        finish(null,{title:String(row.title||code),latest:count});
      };
      script.onerror=()=>finish(new Error('network'));
      script.src='https://api.syosetu.com/novelapi/api/?'+new URLSearchParams({out:'jsonp',callback,ncode:code,of:'n-t-ga',lim:'1'}).toString();
      document.head.appendChild(script);
    });
  }
  function showNewToast(messages) {
    if(!messages.length)return;
    const el=$('newEpisodeToast'); el.textContent=messages.join(' / '); el.classList.remove('hidden');
    clearTimeout(newToastTimer); newToastTimer=setTimeout(()=>el.classList.add('hidden'),6000);
  }
  async function checkNewEpisodes(force=false) {
    if(!newState.enabled||newChecking||document.visibilityState==='hidden')return;
    const candidates=monitoredWorks().filter(([code])=>force||Date.now()-(newWork(code)?.attemptedAt||0)>=NEW_INTERVAL);
    if(!candidates.length)return;
    newChecking=true; renderNewEpisodes();
    const messages=[];
    try {
      for(const [code,title] of candidates) {
        if(!newState.enabled||document.visibilityState==='hidden')break;
        const w=newState.works[code]||{title}; newState.works[code]=w;
        w.attemptedAt=Date.now(); persistNew();
        try {
          const result=await requestNovelMetadata(code);
          if(!newState.enabled)break;
          const previous=Number(w.latest||0);
          const notified=Number(w.notifiedThrough||previous||0);
          w.title=result.title; w.latest=result.latest; w.checkedAt=Date.now(); w.error=false;
          if(!previous) w.notifiedThrough=result.latest;
          else if(result.latest>notified) {
            const n=result.latest-Math.max(notified,Number(w.readThrough||0));
            if(n>0 && Number.isInteger(w.readThrough)) messages.push(`${w.title}：新話が${n}話公開されたよ！`);
            w.notifiedThrough=result.latest;
          }
        } catch {w.error=true;}
        persistNew();
        if(candidates.length>1)await new Promise(r=>setTimeout(r,500));
      }
    } finally {
      newChecking=false; renderNewEpisodes(); updateCurrentLatestTotal();
      if(newState.enabled)showNewToast(messages);
    }
  }
  function renderNewEpisodes() {
    const enabled=!!newState.enabled;
    $('newEpisodeSetup').classList.toggle('hidden',enabled);
    $('newEpisodeRefresh').classList.toggle('hidden',!enabled);
    $('newEpisodeDisable').classList.toggle('hidden',!enabled);
    $('newEpisodeRefresh').disabled=newChecking;
    const count=enabled?totalUnread():0;
    $('newEpisodeCount').textContent=`新着${count}話`;
    $('newEpisodeCount').classList.toggle('hidden',!count);
    $('newEpisodeDot').classList.toggle('hidden',!count);
    $('readerMoreNew').classList.toggle('hidden',!enabled);
    $('readerMoreNewLabel').textContent=count?`新話のお知らせ（${count}話）`:'新話のお知らせ';
    $('readerMoreReadDone').classList.toggle('hidden',!canFinishLatest());
    $('readerMoreButton').setAttribute('aria-label',count?`メニュー、新着${count}話`:'メニュー');
    const list=$('newEpisodeList'); list.replaceChildren();
    if(!enabled){$('newEpisodeStatus').textContent=''; return;}
    const checks=Object.values(newState.works).map(w=>w.checkedAt||0);
    const last=Math.max(0,...checks);
    const failed=Object.values(newState.works).some(w=>w.error);
    $('newEpisodeStatus').textContent=newChecking?'新話を確認中…':(last?`最終確認：${new Date(last).toLocaleString('ja-JP')}`:'まだ確認していません')+(failed?'（一部取得できませんでした）':'');
    for(const [code,title] of monitoredWorks()) {
      const w=newWork(code); if(!w?.latest)continue;
      const row=document.createElement('div'); row.className='new-episode-work';
      const heading=document.createElement('strong'); heading.textContent=w.title||title; row.append(heading);
      const detail=document.createElement('p'); detail.className='new-episode-note';
      detail.textContent=`最新：第${w.latest}話`+(Number.isInteger(w.readThrough)?` ／ 読了：第${w.readThrough}話`:''); row.append(detail);
      if(!Number.isInteger(w.readThrough)) {
        const label=document.createElement('label'); label.textContent='最後に読了した話数（初回設定）';
        const input=document.createElement('input'); input.type='number'; input.inputMode='numeric'; input.min='0'; input.max=String(w.latest); input.value=String(w.latest);
        input.setAttribute('aria-label',`${w.title}の最後に読了した話数`); label.append(input); row.append(label);
        const b=document.createElement('button'); b.type='button'; b.className='new-episode-primary'; b.textContent='この話数まで読了として登録';
        b.onclick=()=>{const val=Number(input.value); if(!input.value||!Number.isSafeInteger(val)||val<0||val>w.latest){input.reportValidity();return;} w.readThrough=val; w.notifiedThrough=Math.max(w.latest,w.notifiedThrough||0); persistNew(); renderNewEpisodes();}; row.append(b);
      } else {
        const n=unreadCount(w);
        const b=document.createElement('button'); b.type='button'; b.className='new-episode-primary';
        b.textContent=n?`新着${n}話・第${w.readThrough+1}話から読む`:`最新話まで読了 ✓`;
        b.disabled=!n;
        b.onclick=()=>openEpisode(`https://ncode.syosetu.com/${code}/${w.readThrough+1}/`,{readingMode:'latest'}); row.append(b);
        const adjust=document.createElement('button'); adjust.type='button'; adjust.className='text-button'; adjust.textContent='読了話数を変更';
        adjust.onclick=()=>{const v=prompt('最後に読了した話数（0〜'+w.latest+'）',String(w.readThrough)); if(v===null||!/^\d+$/.test(v.trim()))return; const n=Number(v); if(!Number.isSafeInteger(n)||n<0||n>w.latest)return; w.readThrough=n; persistNew(); renderNewEpisodes();}; row.append(adjust);
      }
      list.append(row);
    }
  }
  function canFinishLatest() {
    const info=episodeInfoFromUrl(data?.sourceUrl);
    const w=info&&newWork(info.ncode);
    return !!(latestMode&&newState.enabled&&w&&Number.isInteger(w.readThrough)&&info.episode===w.readThrough+1);
  }
  function finishLatestEpisode() {
    if(!canFinishLatest())return false;
    const info=episodeInfoFromUrl(data.sourceUrl); const w=newWork(info.ncode);
    w.readThrough=info.episode; persistNew(); renderNewEpisodes(); return true;
  }
  function applyKnownTotal(ep) {
    const info=episodeInfoFromUrl(ep?.sourceUrl); const w=info&&newWork(info.ncode);
    if(newState.enabled&&w?.latest>Number(ep.total||0)) {
      ep.total=w.latest; if(info.episode<w.latest)ep.nextUrl=buildEpisodeUrl(ep.sourceUrl,info.episode+1);
    }
  }
  function updateCurrentLatestTotal() {
    if(!data||!isReaderVisible())return;
    applyKnownTotal(data);
    const cur=Number(data.current||episodeInfoFromUrl(data.sourceUrl)?.episode||1);
    if(data.total) {const text=`${cur} / ${data.total}`; $('countTop').textContent=text; $('counter').textContent=text;}
    const hasNext=!!data.nextUrl&&(!data.total||cur<data.total);
    $('nextButton').disabled=!hasNext&&!canFinishLatest(); $('horizontalNextButton').disabled=!hasNext&&!canFinishLatest();
    if(settings.writingMode==='vertical')updatePageControls();
  }
  function positionKey(kind,url) {return `narou-reader-${latestMode?'latest-':''}${kind}:${url}`;}
  function advanceLatestOrNext() {
    const cur=Number(data?.current||episodeInfoFromUrl(data?.sourceUrl)?.episode||1);
    const u=buildEpisodeUrl(data?.sourceUrl,cur+1);
    finishLatestEpisode();
    if(u&&(!data?.total||cur<Number(data.total)))openEpisode(u,{startAtBeginning:true});
    else updateCurrentLatestTotal();
  }

  function renderHistory() {
    let history = [];
    try { history = JSON.parse(localStorage.getItem('narou-reader-history') || '[]').slice(0,6); } catch {}
    $('historyList').innerHTML = '';
    $('historyCard').classList.toggle('hidden', !history.length);
    history.forEach(item => {
      const b = document.createElement('button');
      const s = document.createElement('span'); s.textContent = item.workTitle || '作品';
      const st = document.createElement('strong'); st.textContent = item.episodeTitle || item.url;
      b.append(s, st); b.onclick = () => openEpisode(item.url,{readingMode:'reread'});
      $('historyList').appendChild(b);
    });
  }

  function showHome() {
    stopSpeech(); data = null; latestMode=false;
    $('reader').classList.add('hidden'); $('state').classList.add('hidden'); $('home').classList.remove('hidden');
    document.title = 'なろうReader'; renderHistory(); syncHomeUrlToLastEpisode(); renderNewEpisodes();
  }
  function showState(text, error=false) {
    $('home').classList.add('hidden'); $('reader').classList.add('hidden'); $('state').classList.remove('hidden');
    $('stateText').textContent = text; $('spinner').classList.toggle('hidden', error); $('stateBack').classList.toggle('hidden', !error);
  }


  async function openLocalStory(path) {
    latestMode=false;
    showState('創作外伝を開いています…');
    try {
      const res = await fetch(path, { cache: 'no-cache' });
      if (!res.ok) throw new Error('創作外伝を読み込めませんでした。');
      data = await res.json();
      renderReader({ startAtBeginning: false });
    } catch (e) {
      showState(e?.message || '創作外伝を読み込めませんでした。', true);
    }
  }

  function proxyUrl() { return PROXY_URL; }

  function fetchHtmlOnce(url, timeoutMs=12000) {
    return new Promise((resolve, reject) => {
      const base = proxyUrl();
      if (!base) { reject(new Error('本文取得用URLが未設定です。')); return; }

      const callback = `__narouJsonp${Date.now()}_${jsonpSerial++}`;
      const script = document.createElement('script');
      let finished = false;

      const finish = (err, payload) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        try { delete window[callback]; } catch {}
        try { script.remove(); } catch {}
        err ? reject(err) : resolve(payload);
      };

      const timer = setTimeout(() => {
        finish(new Error('本文取得がタイムアウトしました。'));
      }, timeoutMs);

      window[callback] = (payload) => {
        if (!payload || payload.ok !== true || !payload.html) {
          finish(new Error(payload?.error || '本文を取得できませんでした。'));
        } else {
          finish(null, payload.html);
        }
      };

      script.onerror = () => finish(new Error('本文取得用URLへ接続できませんでした。'));
      const sep = base.includes('?') ? '&' : '?';
      script.src = `${base}${sep}callback=${encodeURIComponent(callback)}&url=${encodeURIComponent(url)}&_=${Date.now()}`;
      document.head.appendChild(script);
    });
  }

  async function fetchHtml(url, options={}) {
    const mode = options.mode || 'foreground';
    const isBackground = mode === 'background';
    const attempts = isBackground ? 1 : 2;
    let lastError = null;

    // Foreground fetch:
    //   used only when the episode the user is trying to read is not cached.
    //   It may show the full-screen retry state because there is no readable
    //   episode to preserve.
    //
    // Background fetch:
    //   used by prefetch. It NEVER changes home/reader/state visibility.
    //   It also performs only one network attempt; poor signal simply pauses
    //   prefetch rather than repeatedly using the weak connection.
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await fetchHtmlOnce(url, isBackground ? 10000 : (attempt === 1 ? 12000 : 15000));
      } catch (e) {
        lastError = e;

        if (!isBackground && attempt < attempts) {
          showState(`本文取得を再試行しています… (${attempt + 1}/${attempts})`);
          await new Promise(r => setTimeout(r, 500));
        }
      }
    }

    throw lastError || new Error('本文を取得できませんでした。');
  }

  const TOC_CACHE_VERSION = 2;

  function tocCacheKey(ncode) {
    return `narou-reader-toc-v${TOC_CACHE_VERSION}:${ncode}`;
  }

  function buildEpisodeUrlFromNcode(ncode, episode) {
    return `https://ncode.syosetu.com/${ncode}/${episode}/`;
  }

  async function loadBundledTocDefinition(ncode) {
    const response = await fetch(`/toc/${ncode}.json`, { cache: 'no-cache' });
    if (!response.ok) {
      throw new Error('この作品の章目次はまだ登録されていません。');
    }
    return await response.json();
  }

  async function getCachedEpisodeTitleMap(ncode, startEpisode, endEpisode) {
    const map = new Map();

    // Current episode is always known.
    const currentInfo = episodeInfoFromUrl(data?.sourceUrl);
    if (currentInfo?.ncode === ncode && data?.episodeTitle) {
      map.set(currentInfo.episode, data.episodeTitle);
    }

    // Prefetched/opened episodes in IndexedDB can enrich the list without
    // making any new request to Narou.
    try {
      const db = await openEpisodeDb();
      const items = await new Promise((resolve, reject) => {
        const tx = db.transaction(PREFETCH_STORE, 'readonly');
        const req = tx.objectStore(PREFETCH_STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      db.close();

      for (const item of items) {
        const info = episodeInfoFromUrl(item?.sourceUrl);
        if (
          info?.ncode === ncode &&
          info.episode >= startEpisode &&
          info.episode <= endEpisode &&
          item?.episodeTitle
        ) {
          map.set(info.episode, item.episodeTitle);
        }
      }
    } catch {}

    return map;
  }

  async function fetchWorkToc() {
    const info = episodeInfoFromUrl(data?.sourceUrl);
    if (!info) throw new Error('この作品では目次を利用できません。');

    $('tocStatus').textContent = '章目次を読み込んでいます…';

    const definition = await loadBundledTocDefinition(info.ncode);
    const currentTotal = Number(data?.total || definition.updatedThroughEpisode || 0);

    const chapterDefs = (definition.chapters || []).map((ch, index) => ({
      id: `chapter-${index + 1}`,
      title: ch.title,
      start: Number(ch.start),
      end: Number(ch.end),
      episodes: []
    }));

    if (!chapterDefs.length) throw new Error('章目次データがありません。');

    // If new episodes have appeared after this app version, keep them reachable
    // under the last known chapter until the bundled chapter definition is updated.
    const last = chapterDefs.at(-1);
    if (currentTotal > last.end) last.end = currentTotal;

    for (const ch of chapterDefs) {
      for (let ep = ch.start; ep <= ch.end; ep++) {
        ch.episodes.push({
          chapter: ch.title,
          episode: ep,
          title: '',
          url: buildEpisodeUrlFromNcode(info.ncode, ep)
        });
      }
    }

    // Enrich only the currently visible chapter with titles already in cache.
    const cur = Number(data?.current || info.episode || 0);
    const currentChapter = chapterDefs.find(ch => ch.start <= cur && ch.end >= cur) || chapterDefs[0];
    if (currentChapter) {
      const titleMap = await getCachedEpisodeTitleMap(info.ncode, currentChapter.start, currentChapter.end);
      for (const ep of currentChapter.episodes) {
        ep.title = titleMap.get(ep.episode) || '';
      }
    }

    return {
      ncode: info.ncode,
      total: currentTotal,
      workTitle: definition.workTitle || data?.workTitle || '作品',
      chapters: chapterDefs
    };
  }


  function currentTocChapter(toc) {
    const cur = Number(data?.current || episodeInfoFromUrl(data?.sourceUrl)?.episode || 0);
    return toc?.chapters?.find(ch => ch.episodes.some(ep => ep.episode === cur))
      || toc?.chapters?.find(ch => ch.start <= cur && ch.end >= cur)
      || toc?.chapters?.[0]
      || null;
  }

  function makeTocEpisodeButton(ep) {
    const cur = Number(data?.current || 0);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toc-episode';
    if (ep.episode === cur) button.classList.add('current');
    button.dataset.episode = String(ep.episode);

    const no = document.createElement('span');
    no.className = 'toc-episode-no';
    no.textContent = `第${ep.episode}話`;

    const title = document.createElement('span');
    title.className = 'toc-episode-title';
    const cleanedTitle = String(ep.title || '').replace(/^第[０-９0-9]+話[\s　]*/, '');
    title.textContent = cleanedTitle || (ep.episode === cur ? data?.episodeTitle || '' : '');
    if (!title.textContent) title.classList.add('empty');

    const marker = document.createElement('span');
    marker.className = 'toc-current-marker';
    marker.textContent = ep.episode === cur ? '現在' : '›';

    button.append(no, title, marker);
    button.onclick = () => {
      $('tocDialog').close();
      openEpisode(ep.url, { startAtBeginning: true });
    };
    return button;
  }

  function renderTocCurrent() {
    const content = $('tocContent');
    content.innerHTML = '';
    const chapter = currentTocChapter(tocData);

    $('tocCurrentTab').classList.add('active');
    $('tocAllTab').classList.remove('active');

    if (!chapter) {
      $('tocStatus').textContent = '現在章を取得できませんでした。';
      return;
    }

    $('tocStatus').textContent =
      `${chapter.title}　${chapter.start === chapter.end ? `第${chapter.start}話` : `第${chapter.start}〜${chapter.end}話`}`;

    const list = document.createElement('div');
    list.className = 'toc-episode-list';
    chapter.episodes.forEach(ep => list.appendChild(makeTocEpisodeButton(ep)));
    content.appendChild(list);

    requestAnimationFrame(() => {
      content.querySelector('.toc-episode.current')?.scrollIntoView({ block: 'center' });
    });
  }

  function renderTocAll() {
    const content = $('tocContent');
    content.innerHTML = '';
    const currentChapter = currentTocChapter(tocData);

    $('tocCurrentTab').classList.remove('active');
    $('tocAllTab').classList.add('active');
    $('tocStatus').textContent = `${tocData.chapters.length}章 / 全${tocData.total || '—'}話`;

    tocData.chapters.forEach(ch => {
      const section = document.createElement('section');
      section.className = 'toc-chapter';
      if (ch === currentChapter) section.classList.add('current');

      const head = document.createElement('button');
      head.type = 'button';
      head.className = 'toc-chapter-head';

      const labels = document.createElement('span');
      labels.className = 'toc-chapter-labels';
      const title = document.createElement('strong');
      title.textContent = ch.title;
      const range = document.createElement('small');
      range.textContent = ch.start === ch.end
        ? `第${ch.start}話`
        : `第${ch.start}〜${ch.end}話`;
      labels.append(title, range);

      const arrow = document.createElement('span');
      arrow.className = 'toc-chapter-arrow';
      arrow.textContent = ch === currentChapter ? '−' : '＋';

      const list = document.createElement('div');
      list.className = 'toc-episode-list';
      list.classList.toggle('hidden', ch !== currentChapter);
      ch.episodes.forEach(ep => list.appendChild(makeTocEpisodeButton(ep)));

      head.append(labels, arrow);
      head.onclick = async () => {
        const opening = list.classList.contains('hidden');
        list.classList.toggle('hidden', !opening);
        arrow.textContent = opening ? '−' : '＋';

        if (opening) {
          const titleMap = await getCachedEpisodeTitleMap(tocData.ncode, ch.start, ch.end);
          for (const button of list.querySelectorAll('.toc-episode')) {
            const epNo = Number(button.dataset.episode || 0);
            const titleEl = button.querySelector('.toc-episode-title');
            const cachedTitle = titleMap.get(epNo);
            if (titleEl && cachedTitle) {
              titleEl.textContent = cachedTitle.replace(/^第[０-９0-9]+話[\s　]*/, '');
              titleEl.classList.remove('empty');
            }
          }
        }

        if (opening && ch === currentChapter) {
          requestAnimationFrame(() => {
            list.querySelector('.toc-episode.current')?.scrollIntoView({ block: 'center' });
          });
        }
      };

      section.append(head, list);
      content.appendChild(section);
    });

    requestAnimationFrame(() => {
      content.querySelector('.toc-chapter.current')?.scrollIntoView({ block: 'start' });
    });
  }

  function renderToc() {
    if (!tocData) return;
    if (tocMode === 'all') renderTocAll();
    else renderTocCurrent();
  }

  async function openTocDialog(mode='current') {
    const info = episodeInfoFromUrl(data?.sourceUrl);
    if (!info) {
      alert('小説家になろうの作品で利用できます。');
      return;
    }

    tocMode = mode === 'all' ? 'all' : 'current';
    $('tocWorkTitle').textContent = data?.workTitle || '';
    $('tocStatus').textContent = '目次を読み込んでいます…';
    $('tocContent').innerHTML = '';
    $('tocDialog').dataset.theme = settings.theme || 'paper';
    $('tocDialog').showModal();

    try {
      const sameWork = tocData?.ncode === info.ncode && (!data?.total || Number(tocData.total) === Number(data.total));
      if (!sameWork) {
        if (!tocLoadingPromise) {
          tocLoadingPromise = fetchWorkToc().finally(() => { tocLoadingPromise = null; });
        }
        tocData = await tocLoadingPromise;
      }
      renderToc();
    } catch (e) {
      $('tocStatus').textContent = e?.message || '目次を取得できませんでした。';
      $('tocContent').innerHTML = '<p class="toc-error">通信状態を確認して、もう一度開いてください。</p>';
    }
  }

  function findBodyRoot(doc) {
    const selectors = ['#novel_honbun','.js-novel-text.p-novel__text','.p-novel__text','.js-novel-text','[class*="novel__text"]','[class*="novel-text"]'];
    let best = null;
    for (const sel of selectors) {
      const nodes = [...doc.querySelectorAll(sel)];
      for (const n of nodes) {
        const len = clean(n.textContent).length;
        if (len > 80 && (!best || len > best.len)) best = { el:n, len };
      }
    }
    return best?.el || null;
  }
  function findNav(doc, labels, base) {
    for (const a of doc.querySelectorAll('a[href]')) {
      const label = clean(a.textContent);
      if (labels.some(x => label === x || label.includes(x))) {
        const u = absolute(a.getAttribute('href'), base);
        if (u && u.includes('ncode.syosetu.com')) return u;
      }
    }
    return null;
  }
  function parseEpisode(html, sourceUrl) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('script,style,noscript,iframe').forEach(x => x.remove());
    const root = findBodyRoot(doc);
    if (!root) throw new Error('本文を取得できませんでした。ページ構造が変わった可能性があります。');
    const paragraphPairs = [...root.querySelectorAll('p')].map(p => {
      const display = p.cloneNode(true);
      display.querySelectorAll('rt,rp').forEach(n=>n.remove());
      const segments = [];
      function walk(node) {
        if (node.nodeType===3) { segments.push({text:node.nodeValue||''}); return; }
        if (node.nodeType!==1 || node.matches('rt,rp')) return;
        if (node.matches('ruby')) {
          const base=node.cloneNode(true);
          base.querySelectorAll('rt,rp').forEach(n=>n.remove());
          const text=base.textContent||'';
          const reading=[...node.querySelectorAll('rt')].map(n=>n.textContent||'').join('').trim();
          segments.push({text,reading});
          return;
        }
        if (node.matches('br')) {segments.push({text:'\n'});return;}
        for(const child of node.childNodes) walk(child);
      }
      walk(p);
      return {display:clean(display.textContent),segments};
    }).filter(p=>p.display);
    let paragraphs = paragraphPairs.map(p=>p.display);
    const speechSegments = paragraphPairs.length ? paragraphPairs.map(p=>p.segments) : null;
    if (!paragraphs.length) paragraphs = clean(root.textContent).split(/\n{2,}/).map(clean).filter(Boolean);
    if (!paragraphs.length) throw new Error('本文が見つかりませんでした。');

    const pageTitle = clean(doc.title);
    const h1 = clean(doc.querySelector('h1')?.textContent || '');
    let episodeTitle = h1 || pageTitle.split(' - ').at(-1) || '本文';
    let workTitle = clean(doc.querySelector('.p-novel__title')?.textContent || '');
    if (!workTitle || workTitle === episodeTitle) {
      const episodePath = new URL(sourceUrl).pathname.split('/').filter(Boolean)[0];
      const candidate = [...doc.querySelectorAll('a[href]')].find(a => {
        const href = absolute(a.getAttribute('href'), sourceUrl) || '';
        try { return new URL(href).pathname.replace(/\/$/,'') === `/${episodePath}`; } catch { return false; }
      });
      workTitle = clean(candidate?.textContent || '') || pageTitle.split(' - ')[0] || '作品';
    }
    const bodyText = clean(doc.body?.textContent || '');
    const urlInfo = episodeInfoFromUrl(sourceUrl);
    const current = urlInfo?.episode || null;

    // The page can contain unrelated counters such as the bookmark memo counter "0/400".
    // Find the episode counter that matches the episode number in the URL (e.g. 420/912).
    const allCounts = [...bodyText.matchAll(/(\d+)\s*\/\s*(\d+)/g)]
      .map(m => ({ current: Number(m[1]), total: Number(m[2]) }))
      .filter(x => Number.isFinite(x.current) && Number.isFinite(x.total));

    let episodeCount = current
      ? allCounts.find(x => x.current === current && x.total >= current)
      : null;

    // Fallback: only accept a sensible episode counter. Never accept a total smaller than current.
    if (!episodeCount) {
      episodeCount = allCounts
        .filter(x => x.current > 0 && x.total >= x.current && (!current || x.total >= current))
        .sort((a,b) => b.total - a.total)[0] || null;
    }

    const total = (episodeCount?.total && (!current || episodeCount.total >= current)) ? episodeCount.total : null;
    const chapter = clean(doc.querySelector('.p-novel__chapter-title,.chapter_title')?.textContent || '');

    let prevUrl = findNav(doc,['前へ','前話','前の話'],sourceUrl);
    let nextUrl = findNav(doc,['次へ','次話','次の話'],sourceUrl);

    // HTML側の文言変更やナビ取得失敗に備え、URLからも補完する。
    if (!prevUrl && current && current > 1) prevUrl = buildEpisodeUrl(sourceUrl, current - 1);
    if (!nextUrl && current && (!total || current < total)) nextUrl = buildEpisodeUrl(sourceUrl, current + 1);

    return {
      sourceUrl, workTitle, episodeTitle, chapter,
      current, total, prevUrl, nextUrl,
      indexUrl: findNav(doc,['目次'],sourceUrl), paragraphs, speechSegments
    };
  }

  async function openEpisode(url, options={}) {
    const value = String(url || '').trim();
    if (!validEpisodeUrl(value)) { alert('「小説家になろう」の各話URLを入力してください。'); return; }

    const nextMode = options.readingMode==='latest' || (options.readingMode!=='reread' && latestMode && episodeInfoFromUrl(data?.sourceUrl)?.ncode===episodeInfoFromUrl(value)?.ncode);
    function registerOpen(ep) {
      latestMode=nextMode; applyKnownTotal(ep);
      if(!latestMode){saveLastEpisodeUrl(ep.sourceUrl); saveHistory(ep);}
      renderNewEpisodes();
    }
    // Prefer prefetched data. If present, moving to the next episode makes no network request.
    const prefetched = await loadEpisodeFromAnyCache(value);
    if (prefetched) {
      data = prefetched;
      registerOpen(data);
      renderReader(options);
      setTimeout(() => startPrefetch(data), 350);
      return;
    }

    showState('本文を読み込んでいます…');

    try {
      const html = await fetchHtml(value, { mode: 'foreground' });
      data = parseEpisode(html, value);
      saveEpisodeCache(data);
      await idbPutEpisode(data);
      registerOpen(data);
      renderReader(options);
      setTimeout(() => startPrefetch(data), 350);
    } catch (e) {
      const cached = await loadEpisodeFromAnyCache(value);
      if (cached) {
        data = cached;
        registerOpen(data);
        renderReader(options);
        setTimeout(() => startPrefetch(data), 350);
        return;
      }
      showState(`${e.message || '読み込みに失敗しました。'}
通信状態を確認して、もう一度お試しください。`, true);
    }
  }

  function saveHistory(j) {
    try {
      const old = JSON.parse(localStorage.getItem('narou-reader-history') || '[]');
      const next = [{url:j.sourceUrl,workTitle:j.workTitle,episodeTitle:j.episodeTitle,at:Date.now()},...old.filter(x=>x.url!==j.sourceUrl)].slice(0,20);
      saveUserData('narou-reader-history', JSON.stringify(next));
    } catch {}
  }

  function renderReader(options={}) {
    restoringPosition=true;
    const savedPosition={page:Number(localStorage.getItem(positionKey('page',data.sourceUrl))||1),scroll:Number(localStorage.getItem(positionKey('scroll',data.sourceUrl))||0)};
    verticalPage=options.startAtBeginning?1:savedPosition.page;
    $('state').classList.add('hidden'); $('home').classList.add('hidden'); $('reader').classList.remove('hidden');
    $('workTitle').textContent = (latestMode?'最新話 · ':'')+data.workTitle; $('episodeTitle').textContent = data.episodeTitle; $('chapter').textContent = data.chapter || '';
    const currentWorkInfo = episodeInfoFromUrl(data?.sourceUrl);
    $('readerMoreToc').classList.toggle('hidden', !currentWorkInfo);
    if (tocData && currentWorkInfo && tocData.ncode !== currentWorkInfo.ncode) tocData = null;
    const c = data.current && data.total ? `${data.current} / ${data.total}` : '';
    $('countTop').textContent = c; $('counter').textContent = c; document.title = `${data.episodeTitle} | なろうReader`;
    renderFullEpisodeBody();
    $('prevButton').disabled = !data.prevUrl; $('nextButton').disabled = !data.nextUrl;
    speechIndex = 0;
    refreshSpeechChunks();
    applySettings();
    requestAnimationFrame(() => {
      restoringPosition=false;
      measureVerticalPages(1);
      if (options.startAtEnd && settings.writingMode === 'vertical') {
        // Going backward across an episode boundary should feel continuous:
        // land on the previous episode's final page.
        measureVerticalPages(1);
        goToVerticalPage(verticalPageCount, false, false);
        saveUserData(positionKey('page',data.sourceUrl), String(verticalPageCount));
        updateProgress();
      } else if (options.startAtBeginning) {
        if (settings.writingMode === 'vertical') {
          goToVerticalPage(1, false, false);
          saveUserData(positionKey('page',data.sourceUrl), '1');
        } else {
          window.scrollTo({top:0});
          saveUserData(positionKey('scroll',data.sourceUrl), '0');
        }
        updateProgress();
      } else {
        restorePosition(savedPosition);
      }

      updateCurrentLatestTotal(); renderNewEpisodes();
      if (options.autoSpeak && speechSessionActive) {
        setTimeout(() => {
          refreshSpeechChunks();
          speakFrom(0, { keepSession: true });
        }, 120);
      }
    });
  }

  const SPEECH_DICT_KEY = 'narou-reader-speech-dictionary';
  const SPEECH_DICT_BACKUP_KEY = 'narou-reader-speech-dictionary-backup-v1';
  // Initial seed: ordinary readings of terms used in the official setting
  // collection and anime website. Not a claim of author-confirmed ruby.
  const COMMON_DICT = {
  "回復薬": "かいふくやく",
  "風の精霊": "かぜのせいれい",
  "魚人": "ぎょじん",
  "金庫": "きんこ",
  "効果音": "こうかおん",
  "大剣": "たいけん",
  "宝物庫": "ほうもつこ",
  "魔獣": "まじゅう",
  "態々": "わざわざ",
  "様々": "さまざま",
  "人々": "ひとびと",
  "各々": "おのおの",
  "数々": "かずかず",
  "次々": "つぎつぎ",
  "徐々": "じょじょ",
  "益々": "ますます",
  "中々": "なかなか",
  "時々": "ときどき",
  "度々": "たびたび",
  "日々": "ひび",
  "続々": "ぞくぞく",
  "刻々": "こっこく",
  "少々": "しょうしょう",
  "堂々": "どうどう",
  "淡々": "たんたん",
  "黙々": "もくもく",
  "悠々": "ゆうゆう",
  "散々": "さんざん",
  "別々": "べつべつ",
  "元々": "もともと",
  "偶々": "たまたま",
  "有々": "ありあり",
  "所々": "ところどころ",
  "久々": "ひさびさ",
  "延々": "えんえん"
};
  const HELLMODE_DICT = {
  "召喚士": "しょうかんし",
  "召喚獣": "しょうかんじゅう",
  "召喚術": "しょうかんじゅつ",
  "魔導書": "まどうしょ",
  "農奴": "のうど",
  "学園都市": "がくえんとし",
  "鑑定の儀": "かんていのぎ",
  "虫系統": "むしけいとう",
  "獣系統": "けものけいとう",
  "鳥系統": "とりけいとう",
  "草系統": "くさけいとう",
  "石系統": "いしけいとう",
  "魚系統": "さかなけいとう",
  "鷹の目": "たかのめ",
  "夜目": "よめ",
  "魔力の実": "まりょくのみ",
  "命の草": "いのちのくさ",
  "魔石": "ませき",
  "加護": "かご",
  "魔力消費": "まりょくしょうひ",
  "霊系統": "れいけいとう",
  "竜系統": "りゅうけいとう",
  "天使系統": "てんしけいとう",
  "索敵": "さくてき",
  "諜報": "ちょうほう",
  "飛翔": "ひしょう",
  "巣作り": "すづくり",
  "大地の恵み": "だいちのめぐみ",
  "銀の豆": "ぎんのまめ",
  "九死に一生": "きゅうしにいっしょう",
  "煙幕": "えんまく",
  "五寸釘": "ごすんくぎ",
  "背後霊": "はいごれい",
  "猛毒の牙": "もうどくのきば",
  "超再生": "ちょうさいせい",
  "属性付与": "ぞくせいふよ",
  "覚醒スキル": "かくせいスキル",
  "扇動": "せんどう",
  "急所突き": "きゅうしょづき",
  "産卵": "さんらん",
  "鼠算式": "ねずみざんしき",
  "忠犬": "ちゅうけん",
  "猪突猛進": "ちょとつもうしん",
  "魔力の種": "まりょくのたね",
  "香味野菜": "こうみやさい",
  "天の恵み": "てんのめぐみ",
  "金の豆": "きんのまめ",
  "自己犠牲": "じこぎせい",
  "全反射": "ぜんはんしゃ",
  "収束砲撃": "しゅうそくほうげき",
  "擬態": "ぎたい",
  "怒りの業火": "いかりのごうか",
  "地獄の業火": "じごくのごうか",
  "高速召喚": "こうそくしょうかん",
  "等価交換": "とうかこうかん",
  "投擲": "とうてき",
  "耐久力": "たいきゅうりょく",
  "魔力自然回復": "まりょくしぜんかいふく",
  "名誉男爵": "めいよだんしゃく",
  "神力": "しんりょく",
  "剣聖": "けんせい",
  "剣帝": "けんてい",
  "竜騎兵": "りゅうきへい",
  "竜騎士": "りゅうきし",
  "竜騎将": "りゅうきしょう",
  "竜騎王": "りゅうきおう",
  "竜騎帝": "りゅうきてい",
  "魔導盤": "まどうばん",
  "魔導具": "まどうぐ",
  "魔導キューブ": "まどうキューブ",
  "狂戦士": "きょうせんし",
  "破壊王": "はかいおう",
  "修羅王": "しゅらおう",
  "大魔導士": "だいまどうし",
  "魔導王": "まどうおう",
  "聖王": "せいおう",
  "黒魔導士": "くろまどうし",
  "怪盗王": "かいとうおう",
  "英雄王": "えいゆうおう",
  "剣王": "けんおう",
  "剣豪": "けんごう",
  "鍛造": "たんぞう",
  "鍛錬": "たんれん",
  "錬金": "れんきん",
  "精霊王": "せいれいおう",
  "調停神": "ちょうていしん",
  "獣神ガルム": "じゅうしんガルム",
  "魔王軍": "まおうぐん",
  "世界樹": "せかいじゅ",
  "始まりの巫女": "はじまりのみこ",
  "試しの門": "ためしのもん",
  "審判の門": "しんぱんのもん",
  "特命全権大使": "とくめいぜんけんたいし",
  "ラターシュ王国": "ラターシュおうこく",
  "バウキス帝国": "バウキスていこく",
  "ギアムート帝国": "ギアムートていこく",
  "アルバハル獣王国": "アルバハルじゅうおうこく",
  "グライセン獣王国": "グライセンじゅうおうこく",
  "エルマール教国": "エルマールきょうこく",
  "クレビュール王国": "クレビュールおうこく",
  "プロスティア帝国": "プロスティアていこく",
  "カルバルナ王国": "カルバルナおうこく",
  "ガルレシア大陸": "ガルレシアたいりく",
  "クルメイ要塞都市": "クルメイようさいとし",
  "グランヴェル卿": "グランヴェルきょう",
  "ガララ提督": "ガララていとく",
  "ニコライ神官": "ニコライしんかん",
  "ゼウ獣王子": "ゼウじゅうおうじ",
  "獣王": "じゅうおう",
  "獣王子": "じゅうおうじ",
  "獣王国": "じゅうおうこく",
  "獣人": "じゅうじん",
  "獣神": "じゅうしん",
  "魔王": "まおう",
  "龍王": "りゅうおう",
  "竜王": "りゅうおう",
  "小隕石（プチメテオ）": "プチメテオ",
  "小隕石(プチメテオ)": "プチメテオ",
  "小隕石": "プチメテオ",
  "プチメテオ": "ぷちめてお",
  "ロイヤルガード": "ろいやるがーど",
  "シューティングスター": "しゅーてぃんぐすたー",
  "ホワイトアウト": "ほわいとあうと",
  "フリーズキャノン": "ふりーずきゃのん",
  "ロイヤルオーラ": "ろいやるおーら",
  "マジックイーター": "まじっくいーたー",
  "ソウルセイバー": "そうるせいばー",
  "万里眼": "ばんりがん",
  "鑑定眼": "かんていがん",
  "追跡眼": "ついせきがん",
  "不死鳥の羽": "ふしちょうのはね",
  "戦士の咆哮": "せんしのほうこう",
  "憑依合体": "ひょういがったい",
  "心頭滅却": "しんとうめっきゃく",
  "霊力": "れいりょく",
  "霊獣": "れいじゅう",
  "聖鳥": "せいちょう",
  "神竜": "しんりゅう",
  "近衛騎士": "このえきし",
  "指揮化": "しきか",
  "王化": "おうか",
  "鱗粉": "りんぷん",
  "蜘蛛の糸": "くものいと",
  "裁きの雷": "さばきのいかずち",
  "因果応報": "いんがおうほう",
  "エクストラモード": "えくすとらもーど",
  "エクストラスキル": "えくすとらすきる",
  "デンカ": "でんか",
  "ピョンタ": "ぴょんた",
  "マクリス": "まくりす",
  "クワトロ": "くわとろ",
  "グラハン": "ぐらはん",
  "アレン": "あれん",
  "セシル": "せしる",
  "ドゴラ": "どごら",
  "メルス": "めるす",
  "ゼルディアス": "ぜるでぃあす",
  "火の神フレイヤ": "ひのかみフレイヤ",
  "鳥人国家": "ちょうじんこっか",
  "獣人帝国": "じゅうじんていこく",
  "聖殊": "せいじゅ",
  "邪神教": "じゃしんきょう",
  "邪神教徒": "じゃしんきょうと",
  "邪神": "じゃしん",
  "聖魚": "せいぎょ",
  "精霊神": "せいれいしん",
  "余は": "よは",
  "余も": "よも",
  "余に": "よに",
  "余が": "よが",
  "余の": "よの",
  "余を": "よを",
  "余と": "よと",
  "余へ": "よへ",
  "余から": "よから",
  "余には": "よには",
  "余こそ": "よこそ",
  "余自身": "よじしん",
  "余たち": "よたち",
  "余なら": "よなら",
  "余でも": "よでも",
  "余だけ": "よだけ",
  "余まで": "よまで",
  "余自ら": "よみずから",
  "余ら": "よら"
};
  function validSpeechRows(value) {
    if (!Array.isArray(value)) throw new Error('辞書の形式が不正です');
    const map = new Map();
    for (const row of value) {
      if (typeof row?.from !== 'string' || typeof row?.to !== 'string' ||
          !row.from.trim() || !row.to.trim()) throw new Error('辞書に不正な行があります');
      map.set(row.from.trim(), row.to.trim());
    }
    return [...map].map(([from,to])=>({from,to})).sort((a,b)=>
      a.to.localeCompare(b.to,'ja',{sensitivity:'base',numeric:true}) ||
      a.from.localeCompare(b.from,'ja',{sensitivity:'base',numeric:true}));
  }
  function loadSpeechDictionary() {
    try {
      const raw = localStorage.getItem(SPEECH_DICT_KEY);
      if (raw === null) {
        const backup = localStorage.getItem(SPEECH_DICT_BACKUP_KEY);
        speechDictionary = backup === null ? [] : validSpeechRows(JSON.parse(backup));
      } else speechDictionary = validSpeechRows(JSON.parse(raw));
    } catch (e) {
      console.warn('Dictionary read failed',e);
      // Keep the last valid in-memory copy, never write an empty fallback.
    }
    return speechDictionary;
  }
  function writeSpeechDictionary(rows) {
    try {
      const next = validSpeechRows(rows);
      const raw = localStorage.getItem(SPEECH_DICT_KEY);
      if (raw !== null) {
        const previous = validSpeechRows(JSON.parse(raw));
        if (previous.length) localStorage.setItem(SPEECH_DICT_BACKUP_KEY,JSON.stringify(previous));
      }
      saveUserData(SPEECH_DICT_KEY,JSON.stringify(next));
      speechDictionary = next;
      return true;
    } catch(e) {
      alert('辞書を保存できませんでした。既存データは消去しません。');
      console.warn(e);
      return false;
    }
  }
  function saveSpeechDictionaryFromText(text) {
    try {
      const rows = String(text || '').split(/\r?\n/).map(x=>x.trim()).filter(Boolean).map(line=>{
        const m=line.match(/^(.+?)\s*[=＝]\s*(.+)$/);
        if (!m) throw new Error('表記=よみ の形式で入力してください');
        return {from:m[1],to:m[2]};
      });
      const next=validSpeechRows(rows);
      loadSpeechDictionary();
      if (!next.length && speechDictionary.length &&
          !confirm('マイ辞書の全項目を削除しますか？')) return false;
      return writeSpeechDictionary(next);
    } catch(e) { alert(e.message); return false; }
  }
  function dictionaryToText() {
    return speechDictionary.map(x=>x.from+'='+x.to).join('\n');
  }
  function applySpeechDictionary(text) {
    const info=episodeInfoFromUrl(data?.sourceUrl);
    const standard=info?.ncode==='n3669fw' ? Object.entries(HELLMODE_DICT) : [];
    const map=new Map([...Object.entries(COMMON_DICT),...standard]);
    for(const row of speechDictionary) map.set(row.from,row.to);
    const keys=[...map.keys()].filter(Boolean).sort((a,b)=>b.length-a.length);
    const input=String(text||'');
    let out='';
    for(let i=0;i<input.length;) {
      const key=keys.find(k=>input.startsWith(k,i) && (!k.startsWith('余') || speechDictionary.some(row=>row.from===k) || i===0 || !/\p{Script=Han}/u.test(input[i-1])));
      if(key) {out+=map.get(key);i+=key.length;} else {out+=input[i++];}
    }
    return out;
  }

  function normalizeSpeechText(text, alreadyMapped=false) {
    let out = (alreadyMapped ? String(text || '') : applySpeechDictionary(String(text || '')))
      .replace(/[　\t]+/g, ' ');

    // 標準読み上げ補正：
    // 「100体」「三体」「何体」「数百体」など、数量表現の直後の「体」だけ「たい」へ。
    // 単独の「体」は変更しないので「体が痛い」は従来どおり。
    out = out.replace(
      /((?:[0-9０-９]+|[一二三四五六七八九十百千万億兆何数]+))体/g,
      '$1たい'
    );

    // iOS/Safari TTSの記号名読みを避ける。
    out = out
      .replace(/[！？!?]+/g, '。')
      .replace(/…{2,}/g, '、')
      // 閉じ記号は読み上げ時だけ削除。画面表示は変えない。
      .replace(/[）)\]］】〉》〕〗〙〛」』]/g, '')
      .replace(/([。])(?=[^\s])/g, '$1 ')
      .replace(/、{2,}/g, '、')
      .replace(/。{2,}/g, '。')
      .replace(/\s+/g, ' ')
      .trim();

    return out;
  }

  function splitSpeechSentences(text) {
    const normalized = String(text || '').trim();
    if (!normalized) return [];

    const parts = normalized.match(/[^。]+[。」』]?|.+$/g) || [normalized];
    const out = [];
    let current = '';

    for (const raw of parts) {
      const part = raw.trim();
      if (!part) continue;

      // Shorter utterances sound more natural and are more reliable on iOS.
      if (current && (current.length + part.length > 135)) {
        out.push(current);
        current = '';
      }

      if (part.length > 180) {
        if (current) {
          out.push(current);
          current = '';
        }
        for (let i = 0; i < part.length; i += 120) {
          out.push(part.slice(i, i + 120));
        }
      } else {
        current += (current ? ' ' : '') + part;
      }
    }

    if (current) out.push(current);
    return out;
  }

  function makeSpeechChunks(paragraphs) {
    const out = [];

    paragraphs.forEach((p, paragraphIndex) => {
      const segments=data?.speechSegments?.[paragraphIndex];
      let mapped='';
      if (Array.isArray(segments)) {
        let plain='';
        const flush=()=>{mapped+=applySpeechDictionary(plain);plain='';};
        for (const seg of segments) {
          if (seg.reading) {
            flush();
            mapped+=speechDictionary.find(row=>row.from===seg.text)?.to || seg.reading;
          } else plain+=seg.text||'';
        }
        flush();
      }
      const sentences = splitSpeechSentences(normalizeSpeechText(Array.isArray(segments)?mapped:p,Array.isArray(segments)));
      sentences.forEach(text => out.push({ text, paragraphIndex }));
    });

    return out;
  }

  function refreshSpeechChunks() {
    speechChunks = makeSpeechChunks(data?.paragraphs || []);
    speechIndex = Math.min(speechIndex, Math.max(0, speechChunks.length - 1));
  }

  function refreshSpeechVoices() {
    if (!('speechSynthesis' in window)) return;
    speechVoices = speechSynthesis.getVoices()
      .filter(v => /^ja(?:-|$)/i.test(v.lang || ''))
      .sort((a,b) => Number(b.default) - Number(a.default) || a.name.localeCompare(b.name, 'ja'));

    const select = $('speechVoice');
    if (!select) return;

    const selected = settings.speechVoice || '';
    select.innerHTML = '';

    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = '自動（iPhoneの日本語音声）';
    select.appendChild(auto);

    speechVoices.forEach(v => {
      const option = document.createElement('option');
      option.value = v.name;
      option.textContent = `${v.name}${v.default ? '（既定）' : ''}`;
      select.appendChild(option);
    });

    select.value = speechVoices.some(v => v.name === selected) ? selected : '';
  }

  function selectedSpeechVoice() {
    if (!settings.speechVoice) return null;
    return speechVoices.find(v => v.name === settings.speechVoice) || null;
  }

  function setSpeechButton(active) {
    const b = $('speechButton');
    const icon = b?.querySelector('.control-icon');
    if (icon) icon.textContent = active ? '■' : '▶';
    b?.setAttribute('aria-label', active ? '読み上げ停止' : '読み上げ');
    $('speechQuickDictionaryButton')?.classList.toggle('hidden', !active);
  }

  function updateSpeechStatus() {
    const el = $('speechStatus');
    if (!el) return;

    if (!speechChunks.length) {
      el.textContent = '本文なし';
      return;
    }

    const episode = data?.current ? `第${data.current}話` : '現在話';
    const pos = Math.min(speechChunks.length, speechIndex + 1);
    el.textContent = `${episode}　${pos} / ${speechChunks.length}`;
  }

  function backgroundSpeechEnabled() {
    return settings.speechBackgroundExperimental === true;
  }

  async function startSpeechKeepAlive() {
    if (!backgroundSpeechEnabled()) return;

    try {
      if (!speechKeepAliveAudio) {
        speechKeepAliveAudio = new Audio('/speech-keepalive.wav');
        speechKeepAliveAudio.loop = true;
        speechKeepAliveAudio.preload = 'auto';
        speechKeepAliveAudio.volume = 0.01;
        speechKeepAliveAudio.setAttribute('playsinline', '');
      }

      // Must be initiated while still handling the user's play gesture on iOS.
      await speechKeepAliveAudio.play();

      if ('mediaSession' in navigator) {
        try {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: data?.subtitle || data?.title || 'なろうReader',
            artist: data?.title || 'なろうReader',
            album: data?.current ? `第${data.current}話` : '読み上げ'
          });
          navigator.mediaSession.playbackState = 'playing';

          navigator.mediaSession.setActionHandler?.('play', () => {
            if (!speechSessionActive) return;
            speaking = true;
            startSpeechKeepAlive();
            speakFrom(speechIndex, { keepSession: true });
          });

          navigator.mediaSession.setActionHandler?.('pause', () => {
            speaking = false;
            if ('speechSynthesis' in window) speechSynthesis.cancel();
            try { speechKeepAliveAudio?.pause(); } catch {}
            try { navigator.mediaSession.playbackState = 'paused'; } catch {}
          });
        } catch {}
      }
    } catch {
      // Experimental feature: failure here must never break normal speech.
    }
  }

  function stopSpeechKeepAlive() {
    if (speechKeepAliveAudio) {
      try {
        speechKeepAliveAudio.pause();
        speechKeepAliveAudio.currentTime = 0;
      } catch {}
    }
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.playbackState = 'none'; } catch {}
    }
  }

  async function requestSpeechWakeLock() {
    if (!speechSessionActive || document.visibilityState !== 'visible') return;
    // Experimental background mode intentionally allows the screen to lock.
    if (backgroundSpeechEnabled()) return;
    if (!('wakeLock' in navigator)) return;
    if (speechWakeLock) return;

    try {
      speechWakeLock = await navigator.wakeLock.request('screen');
      speechWakeLock.addEventListener('release', () => {
        speechWakeLock = null;
      });
    } catch {
      speechWakeLock = null;
    }
  }

  async function releaseSpeechWakeLock() {
    if (!speechWakeLock) return;
    try {
      await speechWakeLock.release();
    } catch {}
    speechWakeLock = null;
  }

  function stopSpeech({ keepSession=false } = {}) {
    if ('speechSynthesis' in window) speechSynthesis.cancel();
    speechUtterance = null;
    speaking = false;
    if (!keepSession) {
      speechSessionActive = false;
      speechQuickDialogOpen = false;
      releaseSpeechWakeLock();
      stopSpeechKeepAlive();
      speechWasInterruptedInBackground = false;
      if ($('speechQuickDictionaryDialog')?.open) $('speechQuickDictionaryDialog').close();
    }
    setSpeechButton(false);
    updateSpeechStatus();
  }

  function speechStartIndexForCurrentPage() {
    if (settings.writingMode !== 'vertical' || !verticalLogicalPages?.length) {
      return Math.min(speechIndex, Math.max(0, speechChunks.length - 1));
    }

    const pageItems = verticalLogicalPages[Math.max(0, verticalPage - 1)] || [];
    const paragraphIndexes = pageItems
      .filter(x => x.type === 'text' && Number.isInteger(x.paragraphIndex))
      .map(x => x.paragraphIndex);

    if (!paragraphIndexes.length) return 0;
    const firstParagraph = Math.min(...paragraphIndexes);
    const index = speechChunks.findIndex(x => x.paragraphIndex >= firstParagraph);
    return index >= 0 ? index : 0;
  }

  function followSpeechPosition(chunk) {
    if (!chunk || settings.writingMode !== 'vertical' || !verticalLogicalPages?.length) return;

    const pageIndex = verticalLogicalPages.findIndex(page =>
      page.some(item => item.type === 'text' && item.paragraphIndex === chunk.paragraphIndex)
    );

    if (pageIndex >= 0 && pageIndex + 1 !== verticalPage) {
      goToVerticalPage(pageIndex + 1, false, true);
    }
  }

  async function continueSpeechToNextEpisode() {
    if (!speechSessionActive || !settings.speechAutoNext || !data) {
      stopSpeech();
      return;
    }

    const cur = Number(data.current || episodeInfoFromUrl(data.sourceUrl)?.episode || 1);
    if (data.total && cur >= Number(data.total)) {
      stopSpeech();
      return;
    }

    const nextUrl = buildEpisodeUrl(data.sourceUrl, cur + 1);
    if (!nextUrl) {
      stopSpeech();
      return;
    }

    // Cache is preferred by openEpisode(), so prefetched chapters continue
    // without network access. If unavailable, normal foreground retrieval runs.
    speaking = false;
    setSpeechButton(true);

    try {
      await openEpisode(nextUrl, { startAtBeginning: true, autoSpeak: true });
    } catch {
      stopSpeech();
    }
  }

  function speakFrom(index=0, { keepSession=false } = {}) {
    if (!('speechSynthesis' in window) || !speechChunks.length) return;

    speechSynthesis.cancel();
    speechSessionActive = true;
    speaking = true;
    if (backgroundSpeechEnabled()) {
      startSpeechKeepAlive();
      releaseSpeechWakeLock();
    } else {
      requestSpeechWakeLock();
    }
    speechIndex = Math.min(Math.max(0, Number(index) || 0), speechChunks.length - 1);
    setSpeechButton(true);
    updateSpeechStatus();

    const next = () => {
      if (!speechSessionActive || !speaking) return;

      if (speechIndex >= speechChunks.length) {
        finishLatestEpisode(); updateCurrentLatestTotal();
        continueSpeechToNextEpisode();
        return;
      }

      const chunk = speechChunks[speechIndex];
      followSpeechPosition(chunk);
      updateSpeechStatus();

      const u = new SpeechSynthesisUtterance(chunk.text);
      speechUtterance = u;
      u.lang = 'ja-JP';
      u.rate = Number(settings.speechRate || 1);

      const voice = selectedSpeechVoice();
      if (voice) u.voice = voice;

      u.onend = () => {
        if (!speechSessionActive) return;
        speechIndex++;
        next();
      };

      u.onerror = e => {
        // 'canceled' is normal when the user stops or switches chapters.
        if (e?.error === 'canceled' || e?.error === 'interrupted') {
          if (backgroundSpeechEnabled() && document.visibilityState !== 'visible' && speechSessionActive) {
            speechWasInterruptedInBackground = true;
          }
          return;
        }
        if (backgroundSpeechEnabled() && document.visibilityState !== 'visible' && speechSessionActive) {
          speechWasInterruptedInBackground = true;
          speaking = false;
          return;
        }
        stopSpeech();
      };

      speechSynthesis.speak(u);
    };

    next();
  }

  function openSpeechDialog() {
    loadSpeechDictionary();
    refreshSpeechVoices();

    $('speechDictionary').value = dictionaryToText();
    $('speechAutoNext').checked = settings.speechAutoNext !== false;
    $('speechBackgroundExperimental').checked = settings.speechBackgroundExperimental === true;
    $('speechVoice').value = settings.speechVoice || '';
    updateSpeechStatus();

    $('speechDialog').showModal();
  }

  function openQuickSpeechDictionary() {
    if (!speechSessionActive || !speechChunks.length) return;

    speechQuickResumeIndex = Math.min(
      Math.max(0, speechIndex),
      Math.max(0, speechChunks.length - 1)
    );

    const chunk = speechChunks[speechQuickResumeIndex];
    $('speechQuickCurrentText').textContent = chunk?.text || '';
    $('speechQuickFrom').value = '';
    $('speechQuickTo').value = '';

    // Pause only the current utterance. The reading session itself remains alive.
    speaking = false;
    speechQuickDialogOpen = true;
    if ('speechSynthesis' in window) speechSynthesis.cancel();

    $('speechQuickDictionaryDialog').showModal();
    setTimeout(() => $('speechQuickFrom')?.focus(), 80);
  }

  function resumeSpeechAfterQuickDictionary() {
    if (!speechQuickDialogOpen) return;
    speechQuickDialogOpen = false;

    if (speechSessionActive) {
      setTimeout(() => {
        refreshSpeechChunks();
        speakFrom(speechQuickResumeIndex, { keepSession: true });
      }, 80);
    }
  }

  function saveQuickSpeechDictionary() {
    const from = String($('speechQuickFrom').value || '').trim();
    const to = String($('speechQuickTo').value || '').trim();

    if (!from || !to) {
      alert('「表記」と「よみ」を両方入力してください。');
      return;
    }

    loadSpeechDictionary();

    const next = speechDictionary.filter(row=>row.from!==from).concat({from,to});
    if(!writeSpeechDictionary(next)) return;

    // Keep the full dictionary editor in sync if it is opened later.
    if ($('speechDictionary')) $('speechDictionary').value = dictionaryToText();

    $('speechQuickDictionaryDialog').close();
    resumeSpeechAfterQuickDictionary();
  }


  
  function renderFullEpisodeBody() {
    const body = $('novelBody');
    if (!body || !data) return;

    body.classList.remove('logical-pagination');
    body.innerHTML = '';

    const verticalTitle = document.createElement('p');
    verticalTitle.className = 'vertical-episode-title';
    verticalTitle.textContent = data.episodeTitle || '';
    body.appendChild(verticalTitle);

    data.paragraphs.forEach(text => {
      const p = document.createElement('p');
      p.textContent = text;
      body.appendChild(p);
    });
  }

  function splitLogicalText(text, capacity) {
    const chars = Array.from(String(text || ''));
    const out = [];
    const closers = new Set(Array.from('、。，．！？!?）」』】》〉〕］〗〙’”ぁぃぅぇぉゃゅょっゎァィゥェォャュョッヮー'));

    let i = 0;
    while (i < chars.length) {
      let end = Math.min(chars.length, i + capacity);

      // Reserve a little breathing room so Japanese closing punctuation
      // does not become the first character of the next column.
      if (end < chars.length && closers.has(chars[end]) && end - i > 2) {
        end -= 1;
      }

      if (end <= i) end = Math.min(chars.length, i + capacity);
      out.push(chars.slice(i, end).join(''));
      i = end;
    }

    return out.length ? out : [''];
  }

  function calculateLogicalVerticalMetrics() {
    const body = $('novelBody');
    if (!body) return {
      charsPerColumn: 40,
      columnsPerPage: 7,
      linePitch: VERTICAL_FONT_SIZE * VERTICAL_LINE_HEIGHT,
      titleCharsPerColumn: 22,
      titlePitch: VERTICAL_FONT_SIZE * VERTICAL_LINE_HEIGHT * 1.35
    };

    const style = getComputedStyle(body);
    const padTop = parseFloat(style.paddingTop) || 0;
    const padBottom = parseFloat(style.paddingBottom) || 0;
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;

    const contentHeight = Math.max(120, body.clientHeight - padTop - padBottom);
    const contentWidth = Math.max(120, body.clientWidth - padLeft - padRight);

    // Vertical mode is fixed at 18px / line-height 1.6.
    // Vertical character advance is close to font-size + letter spacing.
    // One-character reserve prevents punctuation from touching the boundary.
    const charAdvance = VERTICAL_FONT_SIZE * 1.035;

    // v0.6.3: current layout still has a little vertical room.
    // Allow two more characters per normal body column.
    // v0.6.5: return body columns to the v0.6.3 character count.
    const charsPerColumn = Math.max(12, Math.floor(contentHeight / charAdvance) + 1);

    const linePitch = VERTICAL_FONT_SIZE * VERTICAL_LINE_HEIGHT;

    // v0.6.0 no longer uses a fixed "N columns per page".
    // Pages are packed by actual logical width in pixels.
    const columnsPerPage = Math.max(3, Math.floor(contentWidth / linePitch));

    // Episode title uses a larger font.
    const titleFontSize = Math.max(24, Math.min(34, window.innerWidth * 0.06));
    const titleCharAdvance = titleFontSize * 1.08;
    const titleCharsPerColumn = Math.max(7, Math.floor(contentHeight / titleCharAdvance) - 1);
    const titlePitch = linePitch * 1.35;

    return {
      charsPerColumn,
      columnsPerPage,
      linePitch,
      titleCharsPerColumn,
      titlePitch,
      contentHeight,
      contentWidth
    };
  }

  function buildLogicalVerticalPages() {
    if (!data) return [[]];

    const m = calculateLogicalVerticalMetrics();
    verticalLogicalMetrics = m;

    const items = [];

    // Widths are logical display widths, not just "column counts".
    // Normal text = one line pitch, title = slightly wider,
    // paragraph spacers = narrow fractional width.
    const normalWidth = m.linePitch;
    const titleWidth = m.linePitch * 1.25;
    const titleGapWidth = m.linePitch * 0.45;
    const paragraphGapWidth = m.linePitch * 0.42;

    const titleChunks = splitLogicalText(data.episodeTitle || '', m.titleCharsPerColumn);
    titleChunks.forEach(chunk => {
      items.push({
        type: 'title',
        text: chunk,
        widthPx: titleWidth
      });
    });

    items.push({ type: 'spacer', widthPx: titleGapWidth });

    data.paragraphs.forEach((text, paragraphIndex) => {
      const chunks = splitLogicalText(text, m.charsPerColumn);

      chunks.forEach(chunk => {
        items.push({
          type: 'text',
          text: chunk,
          widthPx: normalWidth,
          paragraphIndex
        });
      });

      if (paragraphIndex < data.paragraphs.length - 1) {
        items.push({ type: 'spacer', widthPx: paragraphGapWidth });
      }
    });

    const pages = [];
    let page = [];
    let usedPx = 0;

    // Small safety margin protects against iOS/Safari subpixel rounding.
    // Unlike the old +1/+2 column trick, this margin is only a few pixels.
    const availablePx = Math.max(normalWidth * 3, m.contentWidth - 8);

    const pushPage = () => {
      while (page.length && page[page.length - 1].type === 'spacer') {
        usedPx -= page[page.length - 1].widthPx || 0;
        page.pop();
      }
      if (page.length) pages.push(page);
      page = [];
      usedPx = 0;
    };

    for (const item of items) {
      if (item.type === 'spacer' && page.length === 0) continue;

      const itemWidth = item.widthPx || normalWidth;

      // If the next logical column/spacer would overflow the actual
      // reading width, finish this page and start the next one.
      if (page.length && usedPx + itemWidth > availablePx + 0.001) {
        pushPage();
        if (item.type === 'spacer') continue;
      }

      page.push(item);
      usedPx += itemWidth;
    }

    pushPage();

    return pages.length ? pages : [[]];
  }


  function renderLogicalVerticalPage(pageNumber) {
    const body = $('novelBody');
    if (!body || !data) return;

    if (!verticalLogicalPages.length) {
      verticalLogicalPages = buildLogicalVerticalPages();
    }

    const target = Math.min(verticalLogicalPages.length, Math.max(1, Number(pageNumber) || 1));
    const pageItems = verticalLogicalPages[target - 1] || [];

    body.classList.add('logical-pagination');
    body.innerHTML = '';

    const frame = document.createElement('div');
    frame.className = 'logical-page-frame';

    // Normal pages look balanced when centered, but centering a very sparse
    // final page (e.g. only 2–3 columns) looks unnatural in vertical Japanese.
    // Keep only the final page right-aligned; other pages remain centered.
    if (target === verticalLogicalPages.length) {
      frame.classList.add('logical-last-page');
    }

    for (const item of pageItems) {
      if (item.type === 'spacer') {
        const spacer = document.createElement('div');
        spacer.className = 'logical-column-spacer';
        spacer.style.width = `${item.widthPx || 0}px`;
        spacer.style.flexBasis = `${item.widthPx || 0}px`;
        frame.appendChild(spacer);
        continue;
      }

      const col = document.createElement('div');
      col.className = item.type === 'title'
        ? 'logical-column logical-title-column'
        : 'logical-column';
      col.textContent = item.text;
      col.style.width = `${item.widthPx || verticalLogicalMetrics?.linePitch || 28.8}px`;
      col.style.flexBasis = `${item.widthPx || verticalLogicalMetrics?.linePitch || 28.8}px`;
      frame.appendChild(col);
    }

    body.appendChild(frame);
  }

  function rebuildLogicalVerticalPages(keepPage=1) {
    verticalLogicalPages = buildLogicalVerticalPages();
    verticalPageCount = Math.max(1, verticalLogicalPages.length);
    verticalPage = Math.min(verticalPageCount, Math.max(1, Number(keepPage) || 1));
    renderLogicalVerticalPage(verticalPage);
    updatePageControls();
  }

function applySettings() {
    settings = loadJSON('narou-reader-settings', defaults);
    const shell=$('reader'), column=$('readingColumn'), body=$('novelBody');
    const isVertical = settings.writingMode==='vertical';
    const effectiveFontSize = isVertical ? VERTICAL_FONT_SIZE : settings.fontSize;
    const effectiveLineHeight = isVertical ? VERTICAL_LINE_HEIGHT : settings.lineHeight;

    shell.className = `reader-shell theme-${settings.theme}`;
    column.style.setProperty('--reader-width', `${settings.width}px`);
    column.style.setProperty('--font-size', `${effectiveFontSize}px`);
    column.style.setProperty('--line-height', effectiveLineHeight);

    column.classList.toggle('is-vertical', isVertical);
    body.classList.toggle('vertical-writing', isVertical);

    $('widthRow').classList.toggle('hidden', isVertical);
    $('fontSizeRow').classList.toggle('hidden', isVertical);
    $('lineHeightRow').classList.toggle('hidden', isVertical);
    $('verticalFixedNote').classList.toggle('hidden', !isVertical);

    $('horizontalButton').classList.toggle('active', !isVertical);
    $('verticalButton').classList.toggle('active', isVertical);
    document.querySelectorAll('[data-theme]').forEach(b=>b.classList.toggle('active', b.dataset.theme===settings.theme));

    $('fontSize').value=settings.fontSize;
    $('lineHeight').value=settings.lineHeight;
    $('readerWidth').value=settings.width;
    $('fontSizeValue').textContent=`${settings.fontSize}px`;
    $('lineHeightValue').textContent=Number(settings.lineHeight).toFixed(1);
    $('readerWidthValue').textContent=settings.width;

    $('topButton').textContent=isVertical?'最初へ':'↑ 上へ';
    $('pageBar').classList.toggle('hidden', !isVertical);
    $('horizontalPrevButton').classList.toggle('hidden', isVertical);
    $('horizontalNextButton').classList.toggle('hidden', isVertical);
    document.body.classList.toggle('vertical-active', isVertical);
    document.body.classList.toggle('horizontal-active', !isVertical);

    const cur = Number(data?.current || episodeInfoFromUrl(data?.sourceUrl)?.episode || 1);
    $('horizontalPrevButton').disabled = cur <= 1;
    $('horizontalNextButton').disabled = !!data?.total && cur >= Number(data.total);

    requestAnimationFrame(() => {
      if (isVertical) {
        rebuildLogicalVerticalPages(verticalPage);
      } else {
        renderFullEpisodeBody();
      }
      updateProgress();
    });
  }
  function updateSetting(k,v){ settings={...settings,[k]:v}; saveUserData('narou-reader-settings',JSON.stringify(settings)); applySettings(); }

  function getVerticalLogicalPos(el) {
    return verticalPage - 1;
  }

  function setVerticalLogicalPos(el, distance, smooth=false) {
    return distance;
  }

  function collectVerticalLineBoxes(el) {
    return [];
  }

  function normalizeVerticalViewport() {
    // No-op in v0.5.8. Pages are rendered independently.
  }

  function buildVerticalPageStarts() {
    verticalLogicalPages = buildLogicalVerticalPages();
    return verticalLogicalPages.map((_, i) => i);
  }

  function verticalMetrics() {
    return {
      el: $('novelBody'),
      pos: verticalPage - 1,
      starts: verticalLogicalPages.map((_, i) => i),
      count: Math.max(1, verticalLogicalPages.length),
      page: verticalPage,
      max: Math.max(0, verticalLogicalPages.length - 1)
    };
  }

  function measureVerticalPages(keepPage=null) {
    if (!data || settings.writingMode !== 'vertical') return;

    const requested = keepPage ?? verticalPage ?? 1;
    verticalLogicalPages = buildLogicalVerticalPages();
    verticalPageCount = Math.max(1, verticalLogicalPages.length);
    verticalPage = Math.min(verticalPageCount, Math.max(1, Number(requested) || 1));
    updatePageControls();
  }

  function updatePageControls() {
    $('pageIndicator').textContent = `${verticalPage} / ${verticalPageCount}`;

    // On all but the final page, hide one column at the LEFT page boundary.
    // Safari can expose part of the first column of the next page because the
    // viewport width is not an exact multiple of the rendered vertical-line pitch.
    // The next page still begins with that full column, so masking it here removes
    // the visual duplicate without losing any text.
    const novelBody = $('novelBody');
    if (novelBody) {
      novelBody.classList.remove('mask-next-column', 'has-page-edge-peek');
      novelBody.style.removeProperty('--page-boundary-mask');
      novelBody.style.removeProperty('--page-edge-peek');
    }

    // 縦書きは右綴じ。左ボタン＝次ページ、右ボタン＝前ページ。
    // 最終ページ/先頭ページでは同じ場所を次話/前話への移動に使う。
    const atFirst = verticalPage <= 1;
    const atLast = verticalPage >= verticalPageCount;
    const prev = $('prevPageButton');   // 右側
    const next = $('nextPageButton');   // 左側

    const cur = Number(data?.current || episodeInfoFromUrl(data?.sourceUrl)?.episode || 1);
    prev.disabled = atFirst ? cur <= 1 : false;
    next.disabled = atLast ? (!!data?.total && cur >= Number(data.total) && !canFinishLatest()) : false;

    prev.textContent = atFirst ? '前の話' : '›';
    next.textContent = atLast ? (data?.total && cur>=Number(data.total) && canFinishLatest()?'読了':'次の話') : '‹';
    prev.classList.toggle('episode-edge', atFirst);
    next.classList.toggle('episode-edge', atLast);
    prev.setAttribute('aria-label', atFirst ? '前の話へ' : '前のページ');
    next.setAttribute('aria-label', atLast ? (data?.total && cur>=Number(data.total) && canFinishLatest()?'読了にする':'次の話へ') : '次のページ');
  }

  function goToVerticalPage(page, smooth=false, animate=true) {
    if (!data || settings.writingMode !== 'vertical') return;

    if (!verticalLogicalPages.length) {
      measureVerticalPages(verticalPage);
    }

    const oldPage = verticalPage;
    const targetPage = Math.min(verticalPageCount, Math.max(1, Number(page) || 1));
    const direction = targetPage > oldPage ? 1 : (targetPage < oldPage ? -1 : 0);

    verticalPage = targetPage;
    renderLogicalVerticalPage(targetPage);
    updatePageControls();

    if (animate && direction) {
      requestAnimationFrame(() => animateVerticalPageTurn(direction));
    }

    saveUserData(positionKey('page',data.sourceUrl), String(targetPage));
  }

  function openPageJump() {
    measureVerticalPages();
    $('pageJumpRange').max = verticalPageCount; $('pageJumpRange').value = verticalPage;
    $('pageJumpNumber').max = verticalPageCount; $('pageJumpNumber').value = verticalPage;
    $('pageJumpSummary').textContent = `${verticalPage} / ${verticalPageCount} ページ`;

    const currentEp = Number(data?.current || episodeInfoFromUrl(data?.sourceUrl)?.episode || 1);
    $('episodeJumpNumber').value = currentEp;
    $('episodeJumpNumber').min = 1;
    $('episodeJumpNumber').removeAttribute('max');
    if (data?.total && data.total >= currentEp) $('episodeJumpNumber').max = data.total;
    $('episodeJumpTotal').textContent = data?.total ? `/ ${data.total}話` : '話';
    $('episodePrevJump').disabled = currentEp <= 1;
    $('episodeNextJump').disabled = !!data?.total && currentEp >= data.total;
    $('pageJumpDialog').showModal();
  }

  function restorePosition(savedPosition) {
    if (!data) return;
    if (settings.writingMode==='vertical') {
      const savedPage=savedPosition?.page ?? Number(localStorage.getItem(positionKey('page',data.sourceUrl))||1);
      measureVerticalPages(savedPage);
      goToVerticalPage(Math.min(savedPage, verticalPageCount), false, false);
    } else {
      const saved=savedPosition?.scroll ?? Number(localStorage.getItem(positionKey('scroll',data.sourceUrl))||0); window.scrollTo({top:saved,behavior:'instant'});
    }
    updateProgress();
  }
  function updateProgress() {
    if (!data || restoringPosition || !isReaderVisible()) return;
    let pct=0;
    if (settings.writingMode==='vertical') {
      verticalPageCount = Math.max(1, verticalLogicalPages.length || verticalPageCount);
      verticalPage = Math.min(verticalPageCount, Math.max(1, verticalPage));
      pct=verticalPageCount>1?(verticalPage-1)/(verticalPageCount-1)*100:0;
      saveUserData(positionKey('page',data.sourceUrl),String(verticalPage));
      updatePageControls();
    }
    else { const max=document.documentElement.scrollHeight-window.innerHeight; pct=max?window.scrollY/max*100:0; saveUserData(positionKey('scroll',data.sourceUrl),String(window.scrollY)); }
    $('progress').style.width=`${Math.max(0,Math.min(100,pct))}%`;
  }

  $('openElmeaSideStory').onclick=()=>openLocalStory('/local/elmea-side-story-01.json');
  $('urlForm').addEventListener('submit', e=>{e.preventDefault();openEpisode($('episodeUrl').value,{readingMode:'reread'});});
  $('readerMoreHome').onclick=showHome; $('stateBack').onclick=showHome; $('readerMoreSettings').onclick=()=>$('settingsPanel').classList.toggle('hidden');
  $('prevButton').onclick=()=>{
    const cur=Number(data?.current||episodeInfoFromUrl(data?.sourceUrl)?.episode||1);
    const u=cur>1 ? buildEpisodeUrl(data?.sourceUrl,cur-1) : null;
    if(u) openEpisode(u,{startAtBeginning:true});
  };
  $('nextButton').onclick=advanceLatestOrNext;

  $('horizontalPrevButton').onclick=()=>{
    const cur=Number(data?.current||episodeInfoFromUrl(data?.sourceUrl)?.episode||1);
    const u=cur>1 ? buildEpisodeUrl(data?.sourceUrl,cur-1) : null;
    if(u) openEpisode(u,{startAtBeginning:true});
  };
  $('horizontalNextButton').onclick=advanceLatestOrNext;

  $('topButton').onclick=()=>{if(settings.writingMode==='vertical'){goToVerticalPage(1);}else window.scrollTo({top:0,behavior:'smooth'});};
  $('prevPageButton').onclick=()=>{
    if(verticalPage<=1){
      const cur=Number(data?.current||episodeInfoFromUrl(data?.sourceUrl)?.episode||1);
      const u=cur>1 ? buildEpisodeUrl(data?.sourceUrl,cur-1) : null;
      if(u) openEpisode(u,{startAtEnd:true});
    } else {
      goToVerticalPage(verticalPage-1);
    }
  };
  $('nextPageButton').onclick=()=>{
    if(verticalPage>=verticalPageCount){
      advanceLatestOrNext();
    } else {
      goToVerticalPage(verticalPage+1);
    }
  };
  $('pageIndicator').onclick=openPageJump;
  $('pageJumpRange').oninput=e=>{ $('pageJumpNumber').value=e.target.value; $('pageJumpSummary').textContent=`${e.target.value} / ${verticalPageCount} ページ`; };
  $('pageJumpNumber').oninput=e=>{ const v=Math.min(verticalPageCount,Math.max(1,Number(e.target.value)||1)); $('pageJumpRange').value=v; $('pageJumpSummary').textContent=`${v} / ${verticalPageCount} ページ`; };

  $('episodePrevJump').onclick=()=>{
    const v=Math.max(1,(Number($('episodeJumpNumber').value)||1)-1);
    $('episodeJumpNumber').value=v;
  };
  $('episodeNextJump').onclick=()=>{
    let v=(Number($('episodeJumpNumber').value)||1)+1;
    if(data?.total) v=Math.min(data.total,v);
    $('episodeJumpNumber').value=v;
  };

  $('pageJumpDialog').addEventListener('close',()=>{
    if($('pageJumpDialog').returnValue!=='default') return;
    const currentEp = Number(data?.current || episodeInfoFromUrl(data?.sourceUrl)?.episode || 1);
    const targetEp = Math.max(1, Number($('episodeJumpNumber').value)||currentEp);
    if(targetEp !== currentEp){
      const targetUrl = buildEpisodeUrl(data.sourceUrl, targetEp);
      if(targetUrl) openEpisode(targetUrl,{startAtBeginning:true});
      return;
    }
    goToVerticalPage(Number($('pageJumpNumber').value));
  });

  $('fontSize').oninput=e=>updateSetting('fontSize',Number(e.target.value)); $('lineHeight').oninput=e=>updateSetting('lineHeight',Number(e.target.value)); $('readerWidth').oninput=e=>updateSetting('width',Number(e.target.value));
  $('horizontalButton').onclick=()=>updateSetting('writingMode','horizontal'); $('verticalButton').onclick=()=>updateSetting('writingMode','vertical'); document.querySelectorAll('[data-theme]').forEach(b=>b.onclick=()=>updateSetting('theme',b.dataset.theme));

  const closeReaderMoreMenu = () => {
    $('readerMoreMenu')?.classList.add('hidden');
    $('readerMoreButton')?.setAttribute('aria-expanded', 'false');
  };

  $('readerMoreButton').onclick=(e)=>{
    e.stopPropagation();
    const menu = $('readerMoreMenu');
    const opening = menu.classList.contains('hidden');
    menu.classList.toggle('hidden', !opening);
    $('readerMoreButton').setAttribute('aria-expanded', String(opening));
  };

  $('readerMoreMenu').onclick=(e)=>e.stopPropagation();
  document.addEventListener('click', closeReaderMoreMenu);

  $('readerMoreHome').addEventListener('click', closeReaderMoreMenu);
  $('readerMoreSettings').addEventListener('click', closeReaderMoreMenu);
  $('newEpisodeEnable').onclick=()=>{newState.enabled=true; persistNew(); renderNewEpisodes(); checkNewEpisodes(true);};
  $('newEpisodeDisable').onclick=()=>{newState.enabled=false; persistNew(); renderNewEpisodes(); $('newEpisodeToast').classList.add('hidden');};
  $('newEpisodeRefresh').onclick=()=>checkNewEpisodes(true);
  $('readerMoreNew').onclick=()=>{closeReaderMoreMenu(); showHome(); $('newEpisodeCard').scrollIntoView({block:'start'});};
  $('readerMoreReadDone').onclick=()=>{closeReaderMoreMenu(); if(finishLatestEpisode()){updateCurrentLatestTotal();showNewToast(['読了を記録したよ！']);}};
  $('readerMoreToc').addEventListener('click', () => {
    closeReaderMoreMenu();
    openTocDialog('current');
  });

  $('tocClose').onclick=()=> $('tocDialog').close();
  $('tocCurrentTab').onclick=()=> { tocMode='current'; renderToc(); };
  $('tocAllTab').onclick=()=> { tocMode='all'; renderToc(); };

  $('speechDialogClose').onclick=()=> $('speechDialog').close();

  $('speechButton').onclick=()=>{
    if(speaking || speechSessionActive){ stopSpeech(); return; }
    openSpeechDialog();
  };

  document.querySelectorAll('[data-speech-rate]').forEach(b=>b.onclick=()=>{
    settings={...settings,speechRate:Number(b.dataset.speechRate)};
    saveUserData('narou-reader-settings',JSON.stringify(settings));
    document.querySelectorAll('[data-speech-rate]').forEach(x=>x.classList.toggle('active', x===b));
  });

  $('speechStartCurrent').onclick=()=>{
    // Playback does not modify the saved dictionary.
    loadSpeechDictionary();
    settings={...settings,
      speechVoice:$('speechVoice').value,
      speechAutoNext:$('speechAutoNext').checked,
      speechBackgroundExperimental:$('speechBackgroundExperimental').checked
    };
    saveUserData('narou-reader-settings',JSON.stringify(settings));
    refreshSpeechChunks();
    $('speechDialog').close();
    speakFrom(speechStartIndexForCurrentPage());
  };

  $('speechStartBeginning').onclick=()=>{
    // Playback does not modify the saved dictionary.
    loadSpeechDictionary();
    settings={...settings,
      speechVoice:$('speechVoice').value,
      speechAutoNext:$('speechAutoNext').checked,
      speechBackgroundExperimental:$('speechBackgroundExperimental').checked
    };
    saveUserData('narou-reader-settings',JSON.stringify(settings));
    refreshSpeechChunks();
    $('speechDialog').close();
    speakFrom(0);
  };

  $('speechDictionarySave').onclick=()=>{
    if(!saveSpeechDictionaryFromText($('speechDictionary').value)) return;
    refreshSpeechChunks();
    $('speechDictionarySave').textContent='保存済み';
    setTimeout(()=>{$('speechDictionarySave').textContent='辞書を保存';},900);
  };

  $('speechDictionaryExport').onclick=()=>{
    loadSpeechDictionary();
    const url=URL.createObjectURL(new Blob([JSON.stringify(speechDictionary,null,2)],{type:'application/json'}));
    const link=document.createElement('a');
    link.href=url;link.download='narou-reader-dictionary.json';
    document.body.appendChild(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),30000);
  };
  $('speechDictionaryImport').onchange=async e=>{
    const file=e.target.files?.[0];
    try {
      if(!file)return;
      if(file.size>1000000)throw new Error('ファイルが大きすぎます');
      const incoming=validSpeechRows(JSON.parse(await file.text()));
      loadSpeechDictionary();
      // Existing personal readings win on conflicts; import never deletes.
      const merged=validSpeechRows([...incoming,...speechDictionary]);
      if(!writeSpeechDictionary(merged))return;
      $('speechDictionary').value=dictionaryToText();
      refreshSpeechChunks();
      alert('辞書を取り込みました：'+merged.length+'件');
    }catch(err){alert(err.message||'辞書を取り込めませんでした');}
    finally{e.target.value='';}
  };

  $('speechQuickDictionaryButton').onclick=()=>{
    openQuickSpeechDictionary();
  };

  $('speechQuickSave').onclick=()=>{
    saveQuickSpeechDictionary();
  };

  $('speechQuickDictionaryDialog').addEventListener('close', ()=>{
    // Saving resumes explicitly above. Cancel / Escape resumes here.
    if (speechQuickDialogOpen) resumeSpeechAfterQuickDictionary();
  });

  document.addEventListener('visibilitychange', () => {
    if (!speechSessionActive) return;

    if (document.visibilityState === 'visible') {
      if (backgroundSpeechEnabled()) {
        startSpeechKeepAlive();

        // If iOS killed or interrupted speech while hidden, recover from the
        // last known chunk when the PWA becomes active again.
        if (speechWasInterruptedInBackground || (!speechSynthesis.speaking && !speechSynthesis.pending && !speaking)) {
          speechWasInterruptedInBackground = false;
          speaking = true;
          setTimeout(() => speakFrom(speechIndex, { keepSession: true }), 120);
        }
      } else {
        requestSpeechWakeLock();
      }
    } else if (backgroundSpeechEnabled()) {
      // Screen wake lock is automatically released by the browser when hidden.
      // Keep the media element alive and leave SpeechSynthesis untouched.
      startSpeechKeepAlive();
    }
  });

  if ('speechSynthesis' in window) {
    refreshSpeechVoices();
    speechSynthesis.addEventListener?.('voiceschanged', refreshSpeechVoices);
  }
  window.addEventListener('scroll',()=>{if(data&&settings.writingMode!=='vertical')updateProgress();},{passive:true});

  // 縦書きは電子書籍のように左右スワイプで1ページずつ送る。
  $('novelBody').addEventListener('touchstart', e=>{
    if(settings.writingMode!=='vertical' || !e.touches?.length) return;
    touchStartX=e.touches[0].clientX; touchStartY=e.touches[0].clientY; touchStartedAt=Date.now();
  },{passive:true});
  $('novelBody').addEventListener('touchend', e=>{
    if(settings.writingMode!=='vertical' || touchStartX===null || !e.changedTouches?.length) return;
    const dx=e.changedTouches[0].clientX-touchStartX;
    const dy=e.changedTouches[0].clientY-touchStartY;
    const elapsed=Date.now()-touchStartedAt;
    touchStartX=null; touchStartY=null;
    if(elapsed>900 || Math.abs(dx)<42 || Math.abs(dx)<Math.abs(dy)*1.15) return;
    // 縦書きは和書のページ送り方向に合わせ、右スワイプで次、左スワイプで前へ。
    if(dx>0) {
      if(verticalPage>=verticalPageCount) $('nextPageButton').click();
      else goToVerticalPage(verticalPage+1);
    } else {
      if(verticalPage<=1) $('prevPageButton').click();
      else goToVerticalPage(verticalPage-1);
    }
  },{passive:true});

  window.addEventListener('beforeunload',stopSpeech);

  loadSpeechDictionary();
  $('episodeUrl').value=sample; syncHomeUrlToLastEpisode(); renderHistory(); renderNewEpisodes();
  // Launch even if the last hourly check was recent; suppress immediate reload duplicates.
  if(newState.enabled) {
    const last=Math.max(0,...Object.values(newState.works).map(w=>w.attemptedAt||0));
    if(Date.now()-last>=60000)checkNewEpisodes(true); else checkNewEpisodes();
  }
  setInterval(()=>checkNewEpisodes(),NEW_INTERVAL);
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')checkNewEpisodes();});
})();


  // v0.5.6 PWA auto-update
  // - index.html / sw.js are never served from an old app-shell cache
  // - check for a new SW on every app start
  // - new SW activates immediately (skipWaiting)
  // - reload once after controllerchange so the visible UI matches the new version
  if ('serviceWorker' in navigator) {
    const startServiceWorkerUpdate = async () => {
      try {
        const reg = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });

        // Force a network check for a newer worker on each launch.
        try { await reg.update(); } catch {}

        let refreshing = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (refreshing) return;
          refreshing = true;
          location.reload();
        });

        // If an updated worker is already waiting, activate it now.
        if (reg.waiting) {
          reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        }

        reg.addEventListener('updatefound', () => {
          const worker = reg.installing;
          if (!worker) return;

          worker.addEventListener('statechange', () => {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
              worker.postMessage({ type: 'SKIP_WAITING' });
            }
          });
        });
      } catch (e) {
        // PWA update failure must never block reading.
        console.warn('Service Worker update check failed:', e);
      }
    };
    if(document.readyState==='complete')startServiceWorkerUpdate();
    else window.addEventListener('load',startServiceWorkerUpdate,{once:true});
  }
