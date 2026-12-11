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
  const pauseFns = [], resumeFns = [];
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
  const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  const bytesOf = obj => {
    const s = JSON.stringify(obj);
    return encoder ? encoder.encode(s).length : s.length * 3;
  };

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
    const api = ysdk?.features.GameplayAPI;
    if (api) want ? api.start() : api.stop();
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

  async function init() {
    if (await loadScript('/sdk.js', 5000) && window.YaGames) {
      try {
        ysdk = await YaGames.init();
        ysdk.on('game_api_pause', () => setReason('sdk', true));
        ysdk.on('game_api_resume', () => setReason('sdk', false));
        // Нужны только облачные сохранения: имя и аватар не спрашиваем.
        try { player = await ysdk.getPlayer({ scopes: false }); } catch (e) { player = null; }
      } catch (e) { console.warn('SDK init failed', e); ysdk = null; }
    }
    // требование 1.3: звук стоп при потере фокуса — ловим сами, не полагаясь только на SDK
    document.addEventListener('visibilitychange', () => {
      setReason('hidden', document.hidden);
      // При сворачивании или закрытии вкладки сбрасываем отложенное облачное
      // сохранение сразу, чтобы покупки и продажи не потерялись в облаке Яндекса.
      if (document.visibilityState === 'hidden') flushSave();
    });
    window.addEventListener('pagehide', flushSave);
    window.addEventListener('blur', () => setReason('blur', true));
    window.addEventListener('focus', () => setReason('blur', false));
    // мобильные: без контекстного меню, выделения и прокрутки страницы
    document.addEventListener('contextmenu', e => e.preventDefault());
    document.addEventListener('selectstart', e => e.preventDefault());
    document.addEventListener('touchmove', e => { if (!e.target.closest('.scroll')) e.preventDefault(); }, { passive: false });
  }

  const lang = () => {
    const l = ysdk ? ysdk.environment.i18n.lang : (new URLSearchParams(location.search).get('lang') || (navigator.language || 'ru').slice(0, 2).toLowerCase());
    return l;
  };

  const ready = () => ysdk?.features.LoadingAPI?.ready();
  const gameStart = () => { gameplayWanted = true; syncGameplay(); };
  const gameStop = () => { gameplayWanted = false; syncGameplay(); };

  // Реклама только в логических паузах (между заходами). Возвращает Promise, который
  // разрешается, когда игру можно продолжать. Пауза звука и игры — с самого вызова
  // (реклама грузится не сразу) и до onClose/onError, что бы ни было с фокусом.
  function fullscreenAd() {
    if (!ysdk) return Promise.resolve(false);
    return new Promise(res => {
      setReason('ad', true);
      ysdk.adv.showFullscreenAdv({ callbacks: {
        onClose: shown => { setReason('ad', false); res(shown); },
        onError: () => { setReason('ad', false); res(false); },
      } });
    });
  }

  // Ролик за награду: true, если награду нужно выдать.
  function rewarded() {
    if (!ysdk) return Promise.resolve(confirm('[локально] Засчитать просмотр рекламы?'));
    return new Promise(res => {
      let got = false;
      setReason('ad', true);
      ysdk.adv.showRewardedVideo({ callbacks: {
        onRewarded: () => { got = true; },
        onClose: () => { setReason('ad', false); res(got); },
        onError: () => { setReason('ad', false); res(false); },
      } });
    });
  }

  // Сохранение: в облако Яндекса (если есть игрок) и всегда в localStorage — что новее, то и берём.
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
    if (player) {
      try { cloudSave = (await player.getData([SAVE_KEY]))[SAVE_KEY] || null; }
      catch (e) { console.warn('[Platform] облако: сохранение не прочитано, берём localStorage', e); }
    }
    if (local && cloudSave) return (cloudSave.t || 0) >= (local.t || 0) ? cloudSave : local;
    return cloudSave || local || null;
  }

  let saveTimer = null, pending = null;
  function flushSave() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!player || !pending) return;
    const d = pending;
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
