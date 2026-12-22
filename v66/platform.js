// Прослойка между игрой и платформой. Игра зовёт только Platform.*, а не SDK напрямую:
// для Игр ВК/ОК понадобится заменить один этот файл.
// Без SDK (локальная проверка, exp-browser) всё работает на заглушках и localStorage.
const Platform = (() => {
  let ysdk = null, player = null;
  // Причины паузы — по отдельности: игра идёт и звучит, только когда нет ни одной.
  // С одним общим флагом возврат фокуса (или видимой вкладки) снимал паузу и включал
  // звук поверх ещё открытой рекламы, до её onClose — за это площадка отклоняет игру.
  const reasons = { ad: false, sdk: false, hidden: false, blur: false };
  let paused = false;
  // GameplayAPI: игра говорит, идёт ли заход (gameStart/gameStop), а SDK слышит
  // start/stop строго по очереди — и stop на время любой паузы (реклама, свёрнутая
  // вкладка), start после неё, если заход ещё идёт. Прежде stop звучал дважды:
  // в конце захода и снова перед рекламой на обратном пути.
  let gameplayWanted = false, gameplayRunning = false;
  let readySent = false;
  const pauseFns = [], resumeFns = [];
  const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', ' ']);
  const SAVE_KEY = 'save';
  // Облако Яндекса принимает в player.setData не больше 200 КБ на все данные
  // игрока — больше отклоняет. До 10.12.2026 отказ молча глотал .catch(() => {}),
  // и игрок мог терять прогресс в облаке, не зная об этом. Теперь размер
  // меряется до отправки (UTF-8, как уходит по сети): больше лимита — в облако
  // не шлём (оно всё равно откажет), сохранение остаётся в localStorage, а в
  // консоли — ошибка; ближе CLOUD_WARN — предупреждение заранее. Отказ облака
  // (сеть, лимит запросов) — ошибка в консоли и до CLOUD_RETRY_MAX повторов
  // через CLOUD_RETRY_MS, если за это время не пришло сохранение новее.
  // Состояние — Platform.cloudInfo (размер, лимит, последняя ошибка).
  const CLOUD_LIMIT = 200 * 1024;
  const CLOUD_WARN = 160 * 1024;
  const CLOUD_RETRY_MS = 30000;
  const CLOUD_RETRY_MAX = 3;
  const cloud = { bytes: 0, failures: 0, skipped: 0, lastError: '' };
  // Облако в этом сеансе не прочиталось (сеть моргнула, SDK или игрок не поднялись) —
  // что в нём лежит, неизвестно. До 22.12.2026 игра в таком случае начиналась с нуля
  // или со старого местного сохранения и через 10 секунд затирала им облако: игрок
  // терял всё из-за одного неудачного запроса. Теперь такие сохранения помечаются
  // (blind), в облако не идут, пока оно не прочитано, а при следующем запуске
  // побеждает то, где больше заходов, а не то, что записано позже.
  let blind = false;
  // Дольше ответа SDK не ждём: зависший запрос оставлял игрока на экране загрузки.
  const SDK_INIT_TIMEOUT = 20000;
  const CLOUD_READ_TIMEOUT = 8000;
  // Реклама за это время не открылась и не ответила — снимаем паузу.
  const AD_OPEN_TIMEOUT = 20000;
  const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  const bytesOf = obj => {
    const s = JSON.stringify(obj);
    return encoder ? encoder.encode(s).length : s.length * 3;
  };

  // Обещание с пределом ожидания: не ответило за ms — считаем ошибкой.
  function withTimeout(promise, ms, what) {
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`${what}: нет ответа ${ms / 1000} с`)), ms);
      Promise.resolve(promise).then(
        v => { clearTimeout(t); res(v); },
        e => { clearTimeout(t); rej(e); });
    });
  }

  function loadScript(src, timeout) {
    return new Promise(res => {
      const s = document.createElement('script');
      s.src = src; s.async = true;
      const t = setTimeout(() => res(false), timeout);
      s.onload = () => { clearTimeout(t); res(true); };
      s.onerror = () => { clearTimeout(t); res(false); };
      document.head.append(s);
    });
  }

  function syncGameplay() {
    const want = gameplayWanted && !paused;
    if (want === gameplayRunning) return;
    gameplayRunning = want;
    const api = ysdk?.features?.GameplayAPI;
    if (api) want ? api.start?.() : api.stop?.();
  }

  function setReason(key, on) {
    reasons[key] = on;
    const p = Object.values(reasons).some(Boolean);
    if (p !== paused) {
      paused = p;
      (p ? pauseFns : resumeFns).forEach(f => f());
    }
    syncGameplay();
  }

  function isEditable(el) {
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable;
  }

  function isLocalDev() {
    if (typeof location === 'undefined' || !location) return false;
    const host = location.hostname || '';
    return host === 'localhost' || host === '127.0.0.1' || location.protocol === 'file:';
  }

  // Слушатели окна и ввода ставим сразу при загрузке скрипта, до await init():
  // иначе во время загрузки SDK правая кнопка/прокрутка свободны, а свернутая
  // при старте вкладка пропустила бы событие hidden и заиграла бы звук в фоне.
  function bindBrowserGuards() {
    if (typeof document !== 'undefined') {
      if (document.hidden) setReason('hidden', true);
      if (typeof document.addEventListener === 'function') {
        // требование 1.3: звук стоп при потере фокуса — ловим сами, не полагаясь только на SDK
        document.addEventListener('visibilitychange', () => {
          setReason('hidden', !!document.hidden);
          // При сворачивании или закрытии вкладки сбрасываем отложенное облачное
          // сохранение сразу, чтобы покупки и продажи не потерялись в облаке Яндекса.
          if (document.visibilityState === 'hidden') {
            flushSave();
          } else if (typeof document.hasFocus === 'function' && document.hasFocus()) {
            setReason('blur', false);
          }
        });
        // мобильные и браузер: без контекстного меню, выделения и прокрутки страницы
        document.addEventListener('contextmenu', e => e.preventDefault());
        document.addEventListener('selectstart', e => e.preventDefault());
        document.addEventListener('touchmove', e => {
          if (!e.target || typeof e.target.closest !== 'function' || !e.target.closest('.scroll')) {
            e.preventDefault();
          }
        }, { passive: false });
        // стрелки и пробел не должны прокручивать страницу площадки, даже если фокус ушёл с canvas
        document.addEventListener('keydown', e => {
          if ((SCROLL_KEYS.has(e.code) || SCROLL_KEYS.has(e.key)) && !isEditable(e.target)) {
            e.preventDefault();
          }
        }, { passive: false });
      }
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', flushSave);
      window.addEventListener('blur', () => setReason('blur', true));
      window.addEventListener('focus', () => setReason('blur', false));
    }
  }
  bindBrowserGuards();

  async function init() {
    if (await loadScript('/sdk.js', 5000) && window.YaGames) {
      try {
        ysdk = await withTimeout(YaGames.init(), SDK_INIT_TIMEOUT, 'SDK');
        ysdk.on('game_api_pause', () => setReason('sdk', true));
        ysdk.on('game_api_resume', () => setReason('sdk', false));
        // Нужны только облачные сохранения: имя и аватар не спрашиваем.
        try { player = await withTimeout(ysdk.getPlayer({ scopes: false }), CLOUD_READ_TIMEOUT, 'игрок'); }
        catch (e) { console.warn('[Platform] игрок SDK не получен, облака в этом сеансе нет', e); player = null; }
      } catch (e) { console.warn('SDK init failed', e); ysdk = null; }
    }
    if (typeof document !== 'undefined' && document.hidden) {
      setReason('hidden', true);
    }
  }

  const lang = () => {
    const sdkLang = ysdk?.environment?.i18n?.lang;
    if (sdkLang) return String(sdkLang).slice(0, 2).toLowerCase();
    const search = typeof location !== 'undefined' && location.search ? location.search : '';
    const urlLang = new URLSearchParams(search).get('lang');
    const navLang = typeof navigator !== 'undefined' && navigator.language ? navigator.language : '';
    // По правилам модерации Яндекс Игр (п. 2.14) без явного 'ru' отдаём английский.
    return (urlLang || navLang || 'en').slice(0, 2).toLowerCase();
  };

  // LoadingAPI.ready() зовём строго один раз за сессию: смена языка перезапускает сцену Godot.
  // Сообщаем web/shell.html, что первый кадр игры готов и можно плавно снять экран загрузки.
  const ready = () => {
    if (readySent) return;
    readySent = true;
    ysdk?.features?.LoadingAPI?.ready?.();
    if (typeof window !== 'undefined') {
      window.__bigdigReady = true;
      if (typeof window.dispatchEvent === 'function' && typeof Event === 'function') {
        window.dispatchEvent(new Event('bigdig-ready'));
      }
    }
  };
  const gameStart = () => { gameplayWanted = true; syncGameplay(); };
  const gameStop = () => { gameplayWanted = false; syncGameplay(); };

  function finishAd() {
    setReason('ad', false);
    try {
      if (typeof window !== 'undefined' && typeof window.focus === 'function') window.focus();
    } catch (e) {}
    // После закрытия оверлея рекламы в iframe мобильные браузеры часто не шлют
    // window.focus обратно, хотя вкладка видима — сбрасываем устаревший blur.
    if (typeof document !== 'undefined' && !document.hidden) {
      setReason('blur', false);
    }
  }

  // Сторож рекламы: SDK не открыл ролик и не ответил за AD_OPEN_TIMEOUT — игра идёт
  // дальше, а не стоит на паузе навсегда. Открытый ролик сторож не трогает, сколько бы
  // он ни шёл; открылся с опозданием — игра снова на паузе до его закрытия.
  // Запоздалый ответ прошлого ролика паузу нового не снимает (adSeq).
  let adSeq = 0;
  function adWatchdog(giveUp) {
    const me = ++adSeq;
    let timer = setTimeout(() => { timer = null; giveUp(); }, AD_OPEN_TIMEOUT);
    const stop = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };
    return {
      onOpen: () => { stop(); setReason('ad', true); },
      end: () => { stop(); if (me === adSeq) finishAd(); },
    };
  }

  // Реклама только в логических паузах (между заходами). Возвращает Promise, который
  // разрешается, когда игру можно продолжать. Пауза звука и игры — с самого вызова
  // (реклама грузится не сразу) и до onClose/onError/onOffline, что бы ни было с фокусом.
  function fullscreenAd() {
    if (!ysdk) return Promise.resolve(false);
    return new Promise(res => {
      const finish = shown => {
        watch.end();
        res(!!shown);
      };
      const watch = adWatchdog(() => finish(false));
      setReason('ad', true);
      try {
        ysdk.adv.showFullscreenAdv({ callbacks: {
          onOpen: watch.onOpen,
          onClose: shown => finish(shown),
          onError: () => finish(false),
          onOffline: () => finish(false),
        } });
      } catch (e) {
        finish(false);
      }
    });
  }

  // Ролик за награду: true, если награду нужно выдать.
  // Локальный confirm допустим только на localhost/file: на площадке при отказе/таймауте
  // SDK игрок не должен видеть русское системное окно и получать бесплатные награды.
  function rewarded() {
    if (!ysdk) {
      if (!isLocalDev() || typeof confirm !== 'function') return Promise.resolve(false);
      return Promise.resolve(confirm('[локально] Засчитать просмотр рекламы?'));
    }
    return new Promise(res => {
      let got = false;
      const finish = ok => {
        watch.end();
        res(!!ok);
      };
      const watch = adWatchdog(() => finish(false));
      setReason('ad', true);
      try {
        ysdk.adv.showRewardedVideo({ callbacks: {
          onOpen: watch.onOpen,
          onRewarded: () => { got = true; },
          onClose: () => finish(got),
          onError: () => finish(false),
        } });
      } catch (e) {
        finish(false);
      }
    });
  }

  const readCloud = async () =>
    (await withTimeout(player.getData([SAVE_KEY]), CLOUD_READ_TIMEOUT, 'облако'))[SAVE_KEY] || null;
  // Насколько далеко зашло сохранение: число заходов только растёт.
  const progressOf = d => (d && Number(d.runs)) || 0;
  // Облачное и местное: обычно — что новее. Местное записано вслепую (облака тогда не
  // видели) — где больше заходов. «Начать заново» (без version) — всегда по времени.
  function pickSave(local, cloudSave) {
    if (!local || !cloudSave) return cloudSave || local || null;
    if (local.blind && local.version && progressOf(local) !== progressOf(cloudSave)) {
      return progressOf(local) > progressOf(cloudSave) ? local : cloudSave;
    }
    return (cloudSave.t || 0) >= (local.t || 0) ? cloudSave : local;
  }

  // Сохранение: в облако Яндекса (если есть игрок) и всегда в localStorage — что новее, то и
  // берём (pickSave).
  async function load() {
    // Для автора игры: index.html?reset=1 начинает с нуля. Только без SDK,
    // то есть локально — у игроков на площадке параметр ничего не делает.
    // Параметр убирается из адреса, чтобы обновление страницы не стёрло новый прогресс.
    const params = new URLSearchParams(location.search);
    if (!ysdk && params.get('reset') === '1') {
      try { localStorage.removeItem(SAVE_KEY); } catch (e) {}
      params.delete('reset');
      const q = params.toString();
      history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
      return null;
    }
    let local = null, cloudSave = null;
    try { local = JSON.parse(localStorage.getItem(SAVE_KEY)); } catch (e) {}
    blind = true;
    if (player) {
      try { cloudSave = await readCloud(); blind = false; }
      catch (e) { console.warn('[Platform] облако: сохранение не прочитано, берём localStorage', e); }
    }
    return pickSave(local, cloudSave);
  }

  // Облако не прочиталось при запуске: прежде чем писать в него, читаем ещё раз. Пусто
  // или там не больше заходов, чем у нас, — пишем как обычно. Там больше — не трогаем:
  // это прогресс игрока, следующий запуск возьмёт его.
  let checking = false;
  async function recheckCloud() {
    if (checking) return;
    checking = true;
    try {
      const there = await readCloud();
      if (progressOf(there) <= progressOf(pending)) blind = false;
      else console.warn('[Platform] в облаке прогресс больше местного: облако не трогаем до следующего запуска');
    } catch (e) {
      console.warn('[Platform] облако всё ещё не читается, сохраняем только в localStorage', e);
    }
    checking = false;
    if (!blind) flushSave();
  }

  let saveTimer = null, pending = null;
  function flushSave() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!player || !pending) return;
    if (blind) { recheckCloud(); return; }
    const d = pending;
    delete d.blind;
    pending = null;
    const payload = { [SAVE_KEY]: d };
    const bytes = bytesOf(payload);
    cloud.bytes = bytes;
    if (bytes > CLOUD_LIMIT) {
      cloud.skipped++;
      cloud.lastError = `сохранение ${bytes} Б больше лимита облака ${CLOUD_LIMIT} Б`;
      console.error(`[Platform] в облако не отправлено: ${cloud.lastError}; осталось только в localStorage`);
      return;
    }
    if (bytes > CLOUD_WARN) {
      console.warn(`[Platform] облачное сохранение ${bytes} Б — близко к лимиту ${CLOUD_LIMIT} Б`);
    }
    let request;
    try { request = player.setData(payload, true); } catch (e) { cloudFailed(d, e); return; }
    Promise.resolve(request).then(() => {
      cloud.failures = 0;
      cloud.lastError = '';
    }, e => cloudFailed(d, e));
  }

  // Облако отказало: ошибка в консоли и повтор позже — если за это время
  // не пришло сохранение новее (оно уйдёт само) и повторы не кончились.
  function cloudFailed(d, e) {
    cloud.failures++;
    cloud.lastError = String((e && (e.message || e)) || 'неизвестная ошибка');
    console.error(`[Platform] облако отказало в сохранении (${cloud.failures} подряд): ${cloud.lastError}`);
    if (!pending && cloud.failures <= CLOUD_RETRY_MAX) {
      pending = d;
      if (!saveTimer) saveTimer = setTimeout(flushSave, CLOUD_RETRY_MS);
    }
  }

  function save(data, now = false) {
    data.t = Date.now();
    if (blind) data.blind = 1;
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(data)); }
    catch (e) { console.error('[Platform] localStorage: сохранение не записано', e); }
    if (!player) return;
    // лимит 100 запросов за 5 минут: копим и шлём не чаще раза в 10 секунд
    pending = data;
    if (now) flushSave();
    else if (!saveTimer) saveTimer = setTimeout(flushSave, 10000);
  }

  return {
    init, lang, ready, gameStart, gameStop, fullscreenAd, rewarded, load, save,
    // для Godot: его мост JavaScriptBridge не передаёт словари, только строки
    loadJSON: async () => JSON.stringify(await load()),
    saveJSON: (s, now) => save(JSON.parse(s), !!now),
    onPause: f => pauseFns.push(f), onResume: f => resumeFns.push(f),
    get paused() { return paused; }, get hasSdk() { return !!ysdk; },
    // Для отладки в консоли: размер последнего облачного сохранения, лимит,
    // отказы подряд, сколько не отправлено из-за размера, последняя ошибка.
    get cloudInfo() { return { ...cloud, limit: CLOUD_LIMIT }; },
  };
})();

// Мастерская: Godot ищет мост как window.Platform (JavaScriptBridge.get_interface),
// а `const` на верхнем уровне скрипта создаёт глобальную переменную, но не свойство
// window. Без этой строки ya.gd не находит мост и молча работает как вне браузера:
// без рекламы и без облачных сохранений.
window.Platform = Platform;
