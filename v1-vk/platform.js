// Прослойка между игрой и VK Direct Games / Одноклассниками (VK Bridge).
// Реализует тот же интерфейс window.Platform, что и web/platform.js для Яндекс Игр:
// при сборке под ВК/ОК файл копируется как platform.js рядом с vk-bridge.min.js.
// Вне контейнера ВК/ОК (локальная проверка) всё работает на заглушках и localStorage.
const Platform = (() => {
  let inited = false;
  let bridgeReady = false;
  let readySent = false;

  // Причины паузы — по отдельности: игра идёт и звучит, только когда нет ни одной.
  // Возврат фокуса или видимой вкладки не должен включать звук поверх открытой рекламы
  // или свёрнутого мини-приложения ВК.
  const reasons = { ad: false, sdk: false, hidden: false, blur: false };
  let paused = false;
  const pauseFns = [], resumeFns = [];
  const insetFns = [];

  const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', ' ']);

  // Отступ сверху для мобильного клиента ВК: системные кнопки («крестик» и «три точки»)
  // перекрывают верх экрана, а VKWebAppGetConfig иногда приходит позже первого кадра
  // или отдаёт insets.top = 0. Страхуемся минимальным отступом по vk_platform.
  const MOBILE_PLATFORMS = new Set([
    'mobile_android',
    'mobile_iphone',
    'mobile_android_messenger',
    'mobile_iphone_messenger',
  ]);
  const MOBILE_MIN_TOP_INSET = 52;
  const MAX_TOP_INSET = 160;

  // Лимиты рекламы VK Bridge:
  // VKWebAppCheckNativeAds при частых вызовах отдаёт error_code 10 (Requests limit reached),
  // поэтому держим паузу не меньше 30 с между проверками одного формата и кешируем результат.
  const CHECK_THROTTLE_MS = 30000;
  const INTERSTITIAL_COOLDOWN_MS = 30000;
  const AD_CHECK_TIMEOUT_MS = 18000;
  const AD_SHOW_TIMEOUT_MS = 90000;
  const lastCheckAt = { interstitial: -Infinity, reward: -Infinity };
  const adReady = { interstitial: false, reward: false };
  const checkInFlight = { interstitial: null, reward: null };
  const preloadTimers = { interstitial: null, reward: null };
  let adBusy = false;
  let lastInterstitialAt = -Infinity;

  // Облачное хранилище VKWebAppStorage: значение одного ключа ограничено 4096 байтами UTF-8,
  // поэтому JSON сохранения режем на чанки по 900 символов (<= 3600 байт даже для 4-байтовых
  // символов) и пишем количество чанков в saveN самым последним, чтобы обрыв записи не портил
  // предыдущую целую копию.
  const SAVE_KEY = 'save';
  const CHUNK_PREFIX = 'save';
  const CHUNK_COUNT_KEY = 'saveN';
  const CHUNK_CHARS = 900;
  const CLOUD_LIMIT = 200 * 1024;
  const CLOUD_WARN = 160 * 1024;
  const CLOUD_RETRY_MS = 30000;
  const CLOUD_RETRY_MAX = 3;
  const STORAGE_TIMEOUT_MS = 8000;
  const MAX_CHUNKS = 240;
  const STORAGE_GET_BATCH = 20;
  const cloud = { bytes: 0, chunks: 0, failures: 0, skipped: 0, lastError: '' };
  const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  const bytesOfStr = s => (encoder ? encoder.encode(s).length : s.length * 3);

  function getBridge() {
    return typeof window !== 'undefined' && window.vkBridge ? window.vkBridge : null;
  }

  function getSearch() {
    return typeof location !== 'undefined' && location && location.search ? location.search : '';
  }

  function getVkPlatform() {
    try {
      return new URLSearchParams(getSearch()).get('vk_platform') || '';
    } catch (e) {
      return '';
    }
  }

  function computeInitialTopInset() {
    return MOBILE_PLATFORMS.has(getVkPlatform()) ? MOBILE_MIN_TOP_INSET : 0;
  }

  let topInset = computeInitialTopInset();

  function setTopInset(val) {
    const clamped = Math.min(Math.max(0, Math.round(val)), MAX_TOP_INSET);
    if (clamped === topInset) return;
    topInset = clamped;
    insetFns.forEach(fn => {
      try { fn(topInset); } catch (e) {}
    });
  }

  function applyConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    const raw = cfg.insets ? Number(cfg.insets.top) : 0;
    const rawTop = Number.isFinite(raw) && raw >= 0 ? raw : 0;
    const next = MOBILE_PLATFORMS.has(getVkPlatform())
      ? Math.max(rawTop, MOBILE_MIN_TOP_INSET)
      : rawTop;
    setTopInset(next);
  }

  function isEmbeddedEnv() {
    const b = getBridge();
    try {
      if (b && typeof b.isEmbedded === 'function' && b.isEmbedded()) return true;
    } catch (e) {}
    try {
      if (new URLSearchParams(getSearch()).has('vk_app_id')) return true;
    } catch (e) {}
    return false;
  }

  // Любой вызов VK Bridge оборачиваем в таймаут и try/catch: вне контейнера ВК
  // мост может никогда не ответить, а игра не должна зависнуть на загрузке или рекламе.
  function sendBridge(method, params = {}, timeoutMs = 8000) {
    const b = getBridge();
    if (!b || typeof b.send !== 'function') {
      return Promise.reject(new Error('vkBridge unavailable'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const t = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`${method} timeout (${timeoutMs}ms)`));
      }, timeoutMs);
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        fn(val);
      };
      try {
        Promise.resolve(b.send(method, params)).then(
          res => finish(resolve, res),
          err => finish(reject, err)
        );
      } catch (err) {
        finish(reject, err);
      }
    });
  }

  function setReason(key, on) {
    reasons[key] = on;
    const p = Object.values(reasons).some(Boolean);
    if (p !== paused) {
      paused = p;
      (p ? pauseFns : resumeFns).forEach(f => f());
    }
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
  // иначе во время старта правая кнопка/прокрутка свободны, а свернутая при старте
  // вкладка пропустила бы событие hidden и заиграла бы звук в фоне.
  function bindBrowserGuards() {
    if (typeof document !== 'undefined') {
      if (document.hidden) setReason('hidden', true);
      if (typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
          setReason('hidden', !!document.hidden);
          // При сворачивании или закрытии вкладки сбрасываем отложенное облачное
          // сохранение сразу, чтобы покупки и продажи не потерялись.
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

  function checkNativeAd(format, timeoutMs = AD_CHECK_TIMEOUT_MS) {
    if (!bridgeReady) return Promise.resolve(false);
    if (checkInFlight[format]) return checkInFlight[format];
    const now = Date.now();
    if (now - lastCheckAt[format] < CHECK_THROTTLE_MS) {
      return Promise.resolve(adReady[format]);
    }
    lastCheckAt[format] = now;
    const req = sendBridge('VKWebAppCheckNativeAds', { ad_format: format }, timeoutMs)
      .then(res => {
        const ok = Boolean(res && res.result === true);
        adReady[format] = ok;
        return ok;
      })
      .catch(() => {
        adReady[format] = false;
        return false;
      })
      .finally(() => {
        checkInFlight[format] = null;
      });
    checkInFlight[format] = req;
    return req;
  }

  function schedulePreload(format) {
    if (!bridgeReady) return;
    if (preloadTimers[format]) {
      clearTimeout(preloadTimers[format]);
      preloadTimers[format] = null;
    }
    const wait = Math.max(0, CHECK_THROTTLE_MS - (Date.now() - lastCheckAt[format]));
    if (wait === 0) {
      checkNativeAd(format).catch(() => {});
    } else {
      preloadTimers[format] = setTimeout(() => {
        preloadTimers[format] = null;
        checkNativeAd(format).catch(() => {});
      }, wait);
    }
  }

  async function init() {
    if (inited) return;
    inited = true;

    const initialInset = computeInitialTopInset();
    if (initialInset > topInset) setTopInset(initialInset);

    const b = getBridge();
    if (b && isEmbeddedEnv()) {
      if (typeof b.subscribe === 'function') {
        b.subscribe(ev => {
          const detail = ev && ev.detail;
          if (!detail || !detail.type) return;
          if (detail.type === 'VKWebAppViewHide') setReason('sdk', true);
          else if (detail.type === 'VKWebAppViewRestore') setReason('sdk', false);
          else if (detail.type === 'VKWebAppUpdateConfig') applyConfig(detail.data);
        });
      }
      try {
        await sendBridge('VKWebAppInit', {}, 8000);
        bridgeReady = true;
      } catch (e) {
        console.warn('[Platform] VKWebAppInit failed', e);
        bridgeReady = false;
      }
      if (bridgeReady) {
        try {
          const cfg = await sendBridge('VKWebAppGetConfig', {}, 5000);
          applyConfig(cfg);
        } catch (e) {}
        // Предзагружаем рекламу в фоне (с троттлингом), не задерживая первый экран игры.
        checkNativeAd('interstitial').catch(() => {});
        checkNativeAd('reward').catch(() => {});
      }
    }

    if (typeof document !== 'undefined' && document.hidden) {
      setReason('hidden', true);
    }
  }

  const lang = () => {
    const params = new URLSearchParams(getSearch());
    const vkLang = params.get('vk_language');
    const urlLang = params.get('lang');
    const navLang = typeof navigator !== 'undefined' && navigator.language ? navigator.language : '';
    // Для ВК/ОК основной язык по умолчанию — русский.
    return (vkLang || urlLang || navLang || 'ru').slice(0, 2).toLowerCase();
  };

  // Сообщаем web/shell.html, что первый кадр игры готов и можно плавно снять экран загрузки.
  // Идемпотентно: смена языка перезапускает сцену Godot.
  const ready = () => {
    if (readySent) return;
    readySent = true;
    if (typeof window !== 'undefined') {
      window.__bigdigReady = true;
      if (typeof window.dispatchEvent === 'function' && typeof Event === 'function') {
        window.dispatchEvent(new Event('bigdig-ready'));
      }
    }
  };
  const gameStart = () => {};
  const gameStop = () => {};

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

  // Межстраничная реклама только в логических паузах и не чаще раза в 30 секунд.
  async function fullscreenAd() {
    if (!bridgeReady || adBusy) return false;
    if (Date.now() - lastInterstitialAt < INTERSTITIAL_COOLDOWN_MS) return false;
    adBusy = true;
    setReason('ad', true);
    try {
      const res = await sendBridge('VKWebAppShowNativeAds', { ad_format: 'interstitial' }, AD_SHOW_TIMEOUT_MS);
      const shown = Boolean(res && res.result === true);
      if (shown) lastInterstitialAt = Date.now();
      adReady.interstitial = false;
      return shown;
    } catch (e) {
      adReady.interstitial = false;
      return false;
    } finally {
      adBusy = false;
      finishAd();
      schedulePreload('interstitial');
    }
  }

  // Ролик за награду: true строго при res.result === true от VK Bridge.
  // Локальный confirm допустим только на localhost/file: на площадке при отказе/таймауте
  // игрок не должен видеть системное окно и получать бесплатные награды.
  async function rewarded() {
    if (!bridgeReady) {
      if (!isLocalDev() || typeof confirm !== 'function') return false;
      return !!confirm('[локально] Засчитать просмотр рекламы?');
    }
    if (adBusy) return false;
    adBusy = true;
    let adPaused = false;
    try {
      const available = await checkNativeAd('reward', AD_CHECK_TIMEOUT_MS);
      if (!available) return false;
      adPaused = true;
      setReason('ad', true);
      const res = await sendBridge('VKWebAppShowNativeAds', { ad_format: 'reward' }, AD_SHOW_TIMEOUT_MS);
      adReady.reward = false;
      return Boolean(res && res.result === true);
    } catch (e) {
      adReady.reward = false;
      return false;
    } finally {
      adBusy = false;
      if (adPaused) finishAd();
      schedulePreload('reward');
    }
  }

  // Сохранение: в облако VKWebAppStorage (чанки save0..saveK + saveN) и всегда в localStorage.
  // Что свежее по метке времени t — то и берём.
  async function load() {
    // Для автора игры: ?reset=1 сбрасывает прогресс только вне встраивания в ВК/ОК.
    const params = new URLSearchParams(getSearch());
    if (!bridgeReady && !isEmbeddedEnv() && params.get('reset') === '1') {
      try { localStorage.removeItem(SAVE_KEY); } catch (e) {}
      params.delete('reset');
      const q = params.toString();
      if (typeof history !== 'undefined' && typeof history.replaceState === 'function' && typeof location !== 'undefined') {
        history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
      }
      return null;
    }
    let local = null, cloudSave = null;
    try { local = JSON.parse(localStorage.getItem(SAVE_KEY)); } catch (e) {}
    if (bridgeReady) {
      try {
        const countRes = await sendBridge('VKWebAppStorageGet', { keys: [CHUNK_COUNT_KEY] }, STORAGE_TIMEOUT_MS);
        const countList = Array.isArray(countRes && countRes.keys) ? countRes.keys : [];
        const countEntry = countList.find(it => it && it.key === CHUNK_COUNT_KEY);
        const n = countEntry && countEntry.value ? parseInt(countEntry.value, 10) : 0;
        if (Number.isInteger(n) && n > 0 && n <= MAX_CHUNKS) {
          const byKey = Object.create(null);
          const allKeys = [];
          for (let i = 0; i < n; i++) allKeys.push(CHUNK_PREFIX + i);
          for (let start = 0; start < allKeys.length; start += STORAGE_GET_BATCH) {
            const batch = allKeys.slice(start, start + STORAGE_GET_BATCH);
            const res = await sendBridge('VKWebAppStorageGet', { keys: batch }, STORAGE_TIMEOUT_MS);
            const entries = Array.isArray(res && res.keys) ? res.keys : [];
            for (const it of entries) {
              if (it && typeof it.key === 'string') byKey[it.key] = it.value;
            }
          }
          let combined = '';
          let complete = true;
          for (let i = 0; i < n; i++) {
            const part = byKey[CHUNK_PREFIX + i];
            if (typeof part !== 'string' || part.length === 0) {
              complete = false;
              break;
            }
            combined += part;
          }
          if (complete) {
            const parsed = JSON.parse(combined);
            if (parsed && typeof parsed === 'object') cloudSave = parsed;
          } else {
            console.warn('[Platform] облако ВК: неполный набор чанков, берём localStorage');
          }
        }
      } catch (e) {
        console.warn('[Platform] облако ВК: сохранение не прочитано, берём localStorage', e);
      }
    }
    if (local && cloudSave) return (cloudSave.t || 0) >= (local.t || 0) ? cloudSave : local;
    return cloudSave || local || null;
  }

  let saveTimer = null, pending = null, flushing = false;
  function flushSave() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!bridgeReady || !pending) return;
    if (flushing) return;
    const d = pending;
    pending = null;
    const raw = JSON.stringify(d);
    const bytes = bytesOfStr(raw);
    cloud.bytes = bytes;
    if (bytes > CLOUD_LIMIT) {
      cloud.skipped++;
      cloud.lastError = `сохранение ${bytes} Б больше лимита облака ${CLOUD_LIMIT} Б`;
      console.error(`[Platform] в облако ВК не отправлено: ${cloud.lastError}; осталось только в localStorage`);
      return;
    }
    if (bytes > CLOUD_WARN) {
      console.warn(`[Platform] облачное сохранение ${bytes} Б — близко к лимиту ${CLOUD_LIMIT} Б`);
    }
    const chunks = [];
    for (let i = 0; i < raw.length; i += CHUNK_CHARS) {
      chunks.push(raw.slice(i, i + CHUNK_CHARS));
    }
    if (chunks.length > MAX_CHUNKS) {
      cloud.skipped++;
      cloud.lastError = `сохранение заняло ${chunks.length} чанков (лимит ${MAX_CHUNKS})`;
      console.error(`[Platform] в облако ВК не отправлено: ${cloud.lastError}; осталось только в localStorage`);
      return;
    }
    cloud.chunks = chunks.length;
    flushing = true;
    (async () => {
      try {
        for (let i = 0; i < chunks.length; i++) {
          await sendBridge('VKWebAppStorageSet', {
            key: CHUNK_PREFIX + i,
            value: chunks[i],
          }, STORAGE_TIMEOUT_MS);
        }
        // Количество чанков пишем последним: при обрыве на середине старое сохранение
        // или localStorage не пострадают от неполного нового хвоста.
        await sendBridge('VKWebAppStorageSet', {
          key: CHUNK_COUNT_KEY,
          value: String(chunks.length),
        }, STORAGE_TIMEOUT_MS);
        cloud.failures = 0;
        cloud.lastError = '';
      } catch (e) {
        cloudFailed(d, e);
      } finally {
        flushing = false;
        // Если за время записи пришло сохранение новее без отложенного таймера
        // (например, на pagehide или с now=true) — досылаем его сразу.
        if (pending && !saveTimer) flushSave();
      }
    })();
  }

  // Облако отказало: ошибка в консоли и повтор позже — если за это время
  // не пришло сохранение новее и повторы не кончились.
  function cloudFailed(d, e) {
    cloud.failures++;
    cloud.lastError = String((e && (e.message || e)) || 'неизвестная ошибка');
    console.error(`[Platform] облако ВК отказало в сохранении (${cloud.failures} подряд): ${cloud.lastError}`);
    if (!pending && cloud.failures <= CLOUD_RETRY_MAX) {
      pending = d;
      if (!saveTimer) saveTimer = setTimeout(flushSave, CLOUD_RETRY_MS);
    }
  }

  function save(data, now = false) {
    data.t = Date.now();
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(data)); }
    catch (e) { console.error('[Platform] localStorage: сохранение не записано', e); }
    if (!bridgeReady) return;
    // Копим частые сохранения и отправляем не чаще раза в 10 секунд, чтобы не упереться в лимиты VK API.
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
    onInsetChange: f => { if (typeof f === 'function') insetFns.push(f); },
    get paused() { return paused; },
    get hasSdk() { return bridgeReady; },
    get topInset() { return topInset; },
    get isStore() { return true; },
    // Для отладки в консоли: размер, чанки, лимит, отказы подряд, пропущенные, последняя ошибка.
    get cloudInfo() { return { ...cloud, limit: CLOUD_LIMIT }; },
  };
})();

// Godot ищет мост как window.Platform (JavaScriptBridge.get_interface),
// а `const` на верхнем уровне скрипта не создаёт свойство window.
window.Platform = Platform;
