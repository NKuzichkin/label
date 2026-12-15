(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const SETTINGS_KEY = 'home-labels.settings.v3';
  const LEGACY_SETTINGS_KEY = 'home-labels.settings.v2';
  const LEGACY_SETTINGS_KEY_V1 = 'home-labels.settings.v1';
  const HISTORY_KEY = 'home-labels.history.v1';
  const MAX_WEIGHT = 99999;

  const PRODUCT_TYPES = [
    'Говядина', 'Свинина', 'Индейка', 'Курица', 'Конина', 'Кости',
    'Перец фаршированный', 'Клубника', 'Вишня', 'Кабачок', 'Бульон', 'custom'
  ];
  const MEAT_TYPES = new Set(['Говядина', 'Свинина', 'Индейка', 'Курица', 'Конина']);
  const MEAT_SUBTYPES = ['рубленная', 'кусковая', 'фарш'];
  const BROTH_SUBTYPES = ['говядина', 'конина', 'свинина'];
  const BAUD_RATES = [9600, 19200, 38400, 57600, 115200];
  const MEDIA_SENSE_MODES = ['gap', 'mark', 'continuous'];

  const hasSerialApi = 'serial' in navigator &&
    navigator.serial &&
    typeof navigator.serial.requestPort === 'function';
  const serialSupported = hasSerialApi && window.isSecureContext;

  const app = {
    step: 0,
    mode: 'single',
    lastMode: 'single',
    modeChosen: false,
    modePicked: false,
    connection: 'idle',
    port: null,
    portOpen: false,
    savedPorts: [],
    activeBaud: null,
    serialSupported,
    queue: [],
    isPrinting: false,
    streamActive: false,
    history: [],
    lastSinglePrintAt: 0,
    lastValidArea: { widthMm: 52, heightMm: 55 },
    connectErrorText: '',
    idleNote: '',
    connectingPicker: false,
    autoConnectAttempt: false,
    manualDisconnect: false,
    protocolPrev: 'CPCL',
    restoring: false,
    saveTimer: null,
    advanceTimer: null
  };

  const attachedPorts = new WeakSet();
  const voiceLogItems = [];

  let recognition = null;
  let voiceActive = false;
  let voiceWanted = false;
  let voiceRestartTimer = null;
  let voiceSessionId = 0;
  let voiceRecognitionAttempt = 0;
  let voiceRestartStreak = 0;
  let voiceLastError = '';
  let voiceAttemptHadSpeech = false;
  let voiceCommandBuffer = '';
  let voiceCommandBufferTimer = null;
  let voiceCommandBufferUpdatedAt = 0;
  let lastInterimTranscript = '';
  let toastTimer = null;
  let settingsStatusTimer = null;
  let dockRaf = 0;
  let dockHideTimer = null;
  let feedbackAudioContext = null;
  let speechFeedbackRequest = 0;

  /* ------------------------------------------------------------------
     Storage and settings
     ------------------------------------------------------------------ */

  function readJson(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      return null;
    }
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function numberOr(value, fallback) {
    const number = typeof value === 'number'
      ? value
      : Number(String(value ?? '').replace(',', '.'));
    return Number.isFinite(number) ? number : fallback;
  }

  function defaultSettings() {
    return {
      version: 3,
      protocol: 'CPCL',
      baud: 115200,
      widthMm: 52,
      heightMm: 55,
      dpi: 203,
      mediaSense: 'gap',
      gapMm: 2,
      offsetMm: -4.5,
      productType: 'Говядина',
      productSubtype: 'рубленная',
      customProduct: '',
      customSubtype: '',
      voiceProductOverride: true,
      autoReconnect: true,
      lastMode: 'single',
      modePicked: false
    };
  }

  function normalizeSettings(raw) {
    const defaults = defaultSettings();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;

    const protocol = String(raw.protocol ?? raw.protocolSelect ?? defaults.protocol).toUpperCase() === 'TSPL'
      ? 'TSPL'
      : 'CPCL';

    const baudValue = Number(raw.baud ?? raw.baudSelect ?? defaults.baud);
    const baud = BAUD_RATES.includes(baudValue) ? baudValue : defaults.baud;

    const widthCandidate = numberOr(raw.widthMm ?? raw.printWidthMm, defaults.widthMm);
    const heightCandidate = numberOr(raw.heightMm ?? raw.printHeightMm, defaults.heightMm);
    const widthMm = clamp(widthCandidate, 10, 104);
    const heightMm = clamp(heightCandidate, 10, 200);

    const dpi = Number(raw.dpi ?? raw.dpiSelect) === 300 ? 300 : 203;

    const mediaSenseValue = String(raw.mediaSense ?? raw.mediaSenseMode ?? defaults.mediaSense);
    const mediaSense = MEDIA_SENSE_MODES.includes(mediaSenseValue) ? mediaSenseValue : defaults.mediaSense;

    const gapMm = clamp(numberOr(raw.gapMm ?? raw.mediaGapMm, defaults.gapMm), 0, 25.4);
    const offsetMm = clamp(numberOr(raw.offsetMm ?? raw.horizontalOffsetMm, defaults.offsetMm), -10, 10);

    const productType = PRODUCT_TYPES.includes(raw.productType)
      ? raw.productType
      : defaults.productType;
    const productSubtype = typeof raw.productSubtype === 'string'
      ? raw.productSubtype.slice(0, 42)
      : defaults.productSubtype;
    const customProduct = typeof raw.customProduct === 'string'
      ? raw.customProduct.slice(0, 42)
      : '';
    const customSubtype = typeof raw.customSubtype === 'string'
      ? raw.customSubtype.slice(0, 42)
      : '';

    const lastModeValue = raw.lastMode ?? raw.activeTab;
    const lastMode = lastModeValue === 'stream' ? 'stream' : 'single';
    const hasStoredMode = raw.lastMode !== undefined || raw.activeTab !== undefined;
    const modePicked = raw.modePicked === true || raw.modePicked === 'true' ||
      (raw.modePicked === undefined && hasStoredMode);

    const voiceProductOverride = raw.version === 3 && raw.voiceProductOverride !== undefined
      ? raw.voiceProductOverride === true || raw.voiceProductOverride === 'true'
      : defaults.voiceProductOverride;
    const autoReconnect = !(raw.autoReconnect === false || raw.autoReconnect === 'false');

    return {
      version: 3,
      protocol,
      baud,
      widthMm,
      heightMm,
      dpi,
      mediaSense,
      gapMm,
      offsetMm,
      productType,
      productSubtype,
      customProduct,
      customSubtype,
      voiceProductOverride,
      autoReconnect,
      lastMode,
      modePicked
    };
  }

  function readSettings() {
    const saved = readJson(SETTINGS_KEY);
    if (saved && typeof saved === 'object') return normalizeSettings(saved);
    const legacyV2 = readJson(LEGACY_SETTINGS_KEY);
    if (legacyV2 && typeof legacyV2 === 'object') return normalizeSettings(legacyV2);
    const legacyV1 = readJson(LEGACY_SETTINGS_KEY_V1);
    if (legacyV1 && typeof legacyV1 === 'object') return normalizeSettings(legacyV1);
    return defaultSettings();
  }

  function applySettings(settings) {
    app.restoring = true;
    try {
      const protocolRadio = $(settings.protocol === 'TSPL' ? 'protocolTspl' : 'protocolCpcl');
      if (protocolRadio) protocolRadio.checked = true;
      app.protocolPrev = settings.protocol;

      $('baudSelect').value = String(settings.baud);
      $('dpiSelect').value = String(settings.dpi);
      $('printWidthMm').value = String(settings.widthMm);
      $('printHeightMm').value = String(settings.heightMm);
      $('mediaSenseMode').value = settings.mediaSense;
      $('mediaGapMm').value = String(settings.gapMm);
      $('horizontalOffsetMm').value = String(settings.offsetMm);
      $('autoReconnect').checked = settings.autoReconnect;
      $('voiceProductOverride').checked = settings.voiceProductOverride;

      $('productType').value = settings.productType;
      $('customProduct').value = settings.customProduct;
      $('customSubtype').value = settings.customSubtype;

      app.mode = settings.lastMode;
      app.lastMode = settings.lastMode;
      app.modePicked = settings.modePicked;

      updateSubtypes(settings.productSubtype, { persist: false });
    } finally {
      app.restoring = false;
    }
  }

  function collectSettings() {
    const area = readPrintArea();
    const widthMm = area.valid ? area.widthMm : app.lastValidArea.widthMm;
    const heightMm = area.valid ? area.heightMm : app.lastValidArea.heightMm;

    return {
      version: 3,
      protocol: selectedProtocol(),
      baud: getBaud(),
      widthMm,
      heightMm,
      dpi: getDpi(),
      mediaSense: MEDIA_SENSE_MODES.includes($('mediaSenseMode').value)
        ? $('mediaSenseMode').value
        : 'gap',
      gapMm: numberOr($('mediaGapMm').value, 2),
      offsetMm: numberOr($('horizontalOffsetMm').value, -4.5),
      productType: $('productType').value,
      productSubtype: getSubtype(),
      customProduct: $('customProduct').value.trim().slice(0, 42),
      customSubtype: $('customSubtype').value.trim().slice(0, 42),
      voiceProductOverride: $('voiceProductOverride').checked,
      autoReconnect: $('autoReconnect').checked,
      lastMode: app.lastMode,
      modePicked: app.modePicked
    };
  }

  function saveSettings() {
    if (app.restoring) return;
    clearTimeout(app.saveTimer);
    app.saveTimer = setTimeout(persistSettingsNow, 140);
  }

  function persistSettingsNow() {
    clearTimeout(app.saveTimer);
    app.saveTimer = null;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(collectSettings()));
    } catch (error) {
      // Storage can be unavailable in private or restricted contexts.
    }
  }

  function readHistory() {
    const raw = readJson(HISTORY_KEY);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((item) => item && typeof item.product === 'string' && Number.isFinite(Number(item.grams)) && Number.isFinite(Number(item.ts)))
      .slice(0, 8)
      .map((item) => ({
        product: item.product.slice(0, 80),
        grams: Number(item.grams),
        ts: Number(item.ts),
        source: typeof item.source === 'string' ? item.source : 'single'
      }));
  }

  function persistHistory() {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(app.history.slice(0, 8)));
    } catch (error) {
      // Ignore storage errors.
    }
  }

  /* ------------------------------------------------------------------
     Helpers
     ------------------------------------------------------------------ */

  function selectedProtocol() {
    const checked = document.querySelector('input[name="protocol"]:checked');
    return checked && checked.value === 'TSPL' ? 'TSPL' : 'CPCL';
  }

  function getBaud() {
    const baud = Number($('baudSelect').value);
    return BAUD_RATES.includes(baud) ? baud : 115200;
  }

  function getDpi() {
    return Number($('dpiSelect').value) === 300 ? 300 : 203;
  }

  function getSubtype() {
    const checked = $('subtypeChips').querySelector('input[name="productSubtype"]:checked');
    return checked ? checked.value : '';
  }

  function getProduct() {
    const type = $('productType').value;
    if (type === 'custom') {
      return {
        name: $('customProduct').value.trim() || 'Свой продукт',
        subtype: $('customSubtype').value.trim()
      };
    }
    const subtype = $('subtypeField').hidden ? '' : getSubtype();
    return { name: type, subtype };
  }

  function formatDate(date = new Date()) {
    return new Intl.DateTimeFormat('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    }).format(date);
  }

  function fmtMm(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return '—';
    return Number.isInteger(number)
      ? String(number)
      : number.toLocaleString('ru-RU', { maximumFractionDigits: 1 });
  }

  function fmtGrams(value) {
    return Number(value || 0).toLocaleString('ru-RU');
  }

  function capitalize(value) {
    return value ? value.charAt(0).toUpperCase() + value.slice(1) : '';
  }

  function notify(message, error = false, duration = 0) {
    const toast = $('toast');
    toast.textContent = message;
    toast.classList.toggle('error', error);
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('show');
    }, duration || (error ? 4600 : 2800));
  }

  function showSettingsStatus(message, kind = 'success') {
    const status = $('settingsStatus');
    status.textContent = message;
    status.dataset.kind = kind;
    status.hidden = false;
    clearTimeout(settingsStatusTimer);
    settingsStatusTimer = setTimeout(() => {
      status.hidden = true;
    }, kind === 'error' ? 6500 : 4200);
  }

  function clearSettingsStatus() {
    clearTimeout(settingsStatusTimer);
    settingsStatusTimer = null;
    $('settingsStatus').hidden = true;
    $('settingsStatus').textContent = '';
  }

  /* ------------------------------------------------------------------
     Product / subtype UI
     ------------------------------------------------------------------ */

  function renderSubtypeChips(values, preferred) {
    const container = $('subtypeChips');
    container.textContent = '';
    $('subtypeField').hidden = values.length === 0;
    if (!values.length) return;

    const chosen = values.includes(preferred) ? preferred : values[0];
    values.forEach((value) => {
      const label = document.createElement('label');
      label.className = 'chip';

      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'productSubtype';
      input.value = value;
      input.checked = value === chosen;

      const text = document.createElement('span');
      text.textContent = capitalize(value);

      label.append(input, text);
      container.append(label);
    });
  }

  function updateSubtypes(preferred = '', options = {}) {
    const type = $('productType').value;
    const custom = type === 'custom';
    const values = custom
      ? []
      : MEAT_TYPES.has(type)
        ? MEAT_SUBTYPES
        : type === 'Бульон'
          ? BROTH_SUBTYPES
          : [];

    document.body.classList.toggle('has-custom-product', custom);
    $('customFields').hidden = !custom;
    renderSubtypeChips(values, preferred);
    updatePreview();

    if (options.persist !== false) saveSettings();
  }

  /* ------------------------------------------------------------------
     Print area / preview
     ------------------------------------------------------------------ */

  function readPrintArea() {
    const widthMm = Number($('printWidthMm').value);
    const heightMm = Number($('printHeightMm').value);
    const valid = Number.isFinite(widthMm) && widthMm >= 10 && widthMm <= 104 &&
      Number.isFinite(heightMm) && heightMm >= 10 && heightMm <= 200;
    return { widthMm, heightMm, valid };
  }

  function connectionSummaryText() {
    return `${selectedProtocol() === 'TSPL' ? 'TSPL2' : 'CPCL'} · ${app.activeBaud || getBaud()} бод · ${fmtMm(app.lastValidArea.widthMm)} × ${fmtMm(app.lastValidArea.heightMm)} мм`;
  }

  function updateProfileSummary() {
    const area = app.lastValidArea;
    const protocol = selectedProtocol() === 'TSPL' ? 'TSPL2' : 'CPCL';
    $('profileSummary').textContent = `${protocol} · ${fmtMm(area.widthMm)} × ${fmtMm(area.heightMm)} мм`;
    $('previewMeta').textContent = `${fmtMm(area.widthMm)} × ${fmtMm(area.heightMm)} мм · ${getDpi()} dpi`;

    if (app.connection === 'connected' && app.portOpen) {
      $('connectNote').textContent = connectionSummaryText();
    }
  }

  function syncPrintAreaUi() {
    const area = readPrintArea();
    const note = $('printAreaNote');

    if (!area.valid) {
      note.classList.add('is-error');
      note.textContent = 'Ширина должна быть от 10 до 104 мм, высота — от 10 до 200 мм.';
      return false;
    }

    note.classList.remove('is-error');
    app.lastValidArea = { widthMm: area.widthMm, heightMm: area.heightMm };
    note.textContent = `Область ${fmtMm(area.widthMm)} × ${fmtMm(area.heightMm)} мм. Этикетка вписывается без искажений.`;

    const canvas = $('labelPreview');
    const nextWidth = Math.max(80, Math.round(area.widthMm * 8));
    const nextHeight = Math.max(80, Math.round(area.heightMm * 8));
    if (canvas.width !== nextWidth || canvas.height !== nextHeight) {
      canvas.width = nextWidth;
      canvas.height = nextHeight;
    }

    updateProfileSummary();
    updatePreview();
    return true;
  }

  function updatePreview() {
    const product = getProduct();
    const rawWeight = $('weightInput').value.trim();
    const grams = rawWeight === '' ? null : Number(rawWeight);
    const date = formatDate(new Date());

    $('previewDate').textContent = date;
    $('labelPreview').setAttribute(
      'aria-label',
      `Предпросмотр этикетки: ${product.name}${product.subtype ? ', ' + product.subtype : ''}, ${grams == null ? 'вес не указан' : fmtGrams(grams) + ' г'}, ${date}`
    );
    drawLabel($('labelPreview'), product, grams, date);
  }

  function fitFont(ctx, text, maxWidth, startSize, minSize, weight = '700') {
    let size = startSize;
    while (size > minSize) {
      ctx.font = `${weight} ${size}px Arial, sans-serif`;
      if (ctx.measureText(text).width <= maxWidth) break;
      size -= 1;
    }
    ctx.font = `${weight} ${size}px Arial, sans-serif`;
    return size;
  }

  function wrapText(ctx, text, maxWidth, fontSize, maxLines = 2) {
    const words = String(text).split(/\s+/).filter(Boolean);
    const lines = [];
    let line = '';
    ctx.font = `700 ${fontSize}px Arial, sans-serif`;
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth || !line) line = candidate;
      else {
        lines.push(line);
        line = word;
      }
    }
    if (line) lines.push(line);
    if (lines.length > maxLines) {
      const kept = lines.slice(0, maxLines);
      kept[maxLines - 1] = kept[maxLines - 1].slice(0, Math.max(1, kept[maxLines - 1].length - 1)) + '…';
      return kept;
    }
    return lines;
  }

  function drawLabel(canvas, product, grams, dateText) {
    const ctx = canvas.getContext('2d', { alpha: false });
    const width = canvas.width;
    const height = canvas.height;

    const scale = Math.min(width / 464, height / 480);
    const offsetX = (width - 464 * scale) / 2;
    const offsetY = (height - 480 * scale) / 2;

    ctx.save();
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.translate(offsetX, offsetY);
    ctx.scale(scale, scale);

    ctx.strokeStyle = '#111';
    ctx.fillStyle = '#111';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';

    const mainLines = wrapText(ctx, product.name, 408, 68, 2);
    let mainSize = 68;
    while (mainSize > 38) {
      ctx.font = `800 ${mainSize}px Arial, sans-serif`;
      if (mainLines.every((line) => ctx.measureText(line).width <= 408)) break;
      mainSize -= 1;
    }
    ctx.font = `800 ${mainSize}px Arial, sans-serif`;
    const mainStartY = mainLines.length === 1 ? 128 : 90;
    mainLines.forEach((line, index) => {
      ctx.fillText(line, 232, mainStartY + index * (mainSize + 5));
    });

    if (product.subtype) {
      const subtypeLines = wrapText(ctx, product.subtype, 408, 49, 2);
      let subtypeSize = 49;
      while (subtypeSize > 29) {
        ctx.font = `800 ${subtypeSize}px Arial, sans-serif`;
        if (subtypeLines.every((line) => ctx.measureText(line).width <= 408)) break;
        subtypeSize -= 1;
      }
      ctx.font = `800 ${subtypeSize}px Arial, sans-serif`;
      const subtypeStartY = mainLines.length > 1 ? 210 : 202;
      if (subtypeLines.length > 1) subtypeSize = Math.min(subtypeSize, 42);
      ctx.font = `800 ${subtypeSize}px Arial, sans-serif`;
      const lineGap = subtypeSize + 2;
      subtypeLines.forEach((line, index) => {
        ctx.fillText(line, 232, subtypeStartY + index * lineGap);
      });
    }

    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(28, 292);
    ctx.lineTo(436, 292);
    ctx.stroke();

    const weightText = grams == null || grams === ''
      ? '— г'
      : `${Number(grams).toLocaleString('ru-RU')} г`;
    fitFont(ctx, weightText, 412, 78, 42, '700');
    ctx.fillText(weightText, 232, 359);

    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(72, 393);
    ctx.lineTo(392, 393);
    ctx.stroke();

    ctx.font = '600 25px Arial, sans-serif';
    ctx.fillText(dateText, 232, 438);
    ctx.restore();
  }

  /* ------------------------------------------------------------------
     Stepper / modes / connection UI
     ------------------------------------------------------------------ */

  const STEP_INFO = {
    1: { label: 'Принтер', announcement: 'Подключите принтер, чтобы продолжить.' },
    2: { label: 'Режим', announcement: 'Выберите способ печати.' },
    3: { label: 'Печать', announcement: 'Введите вес и нажмите печать.' }
  };

  function canGoTo(step) {
    if (step === 1) return true;
    if (!app.portOpen) return false;
    if (step === 2) return true;
    return app.modeChosen;
  }

  function updateStepper() {
    const steps = $$('.step');
    steps.forEach((button) => {
      const number = Number(button.dataset.stepTarget);
      const current = number === app.step;
      const done = number < app.step;
      const available = canGoTo(number);

      button.classList.toggle('is-current', current);
      button.classList.toggle('is-done', done);
      button.disabled = !current && !available;
      button.setAttribute('aria-current', current ? 'step' : 'false');

      const stateLabel = current
        ? 'Текущий шаг'
        : done
          ? 'Пройден'
          : available
            ? 'Доступен'
            : 'Недоступен без принтера';
      button.setAttribute('aria-label', `Шаг ${number}. ${STEP_INFO[number].label}. ${stateLabel}`);
    });

    const rails = $$('.step-rail');
    if (rails[0]) rails[0].classList.toggle('is-done', app.step >= 2);
    if (rails[1]) rails[1].classList.toggle('is-done', app.step >= 3);
  }

  function focusForStep(step) {
    if (step === 1) {
      if (app.portOpen) {
        $('resumeBtn').focus();
      } else if (!$('connectBtn').disabled && !$('connectBtn').hidden) {
        $('connectBtn').focus();
      } else {
        const current = document.querySelector('.step.is-current');
        if (current) current.focus();
      }
      return;
    }

    if (step === 2) {
      (app.lastMode === 'stream' ? $('modeStream') : $('modeSingle')).focus();
      return;
    }

    if (step === 3) {
      const input = $('weightInput');
      input.focus();
      if (app.mode === 'single' && input.value) input.select();
    }
  }

  function goToStep(step, options = {}) {
    if (!canGoTo(step)) {
      if (step > 1 && !app.portOpen) {
        notify('Сначала подключите принтер', true);
        goToStep(1, { focus: true });
      } else if (step === 3 && !app.modeChosen) {
        goToStep(2, { focus: true });
      }
      return false;
    }

    if (app.step === step && !options.force) {
      if (options.focus !== false) focusForStep(step);
      return true;
    }

    if (app.step === 3 && step !== 3) {
      app.streamActive = false;
      stopVoice(false);
      ['weightInput', 'customProduct', 'customSubtype'].forEach((id) => {
        const field = $(id);
        if (field) field.blur();
      });
    }

    app.step = step;
    $('step1').hidden = step !== 1;
    $('step2').hidden = step !== 2;
    $('step3').hidden = step !== 3;

    if (step === 3) {
      clearPrintError();
      if (app.mode === 'stream' && app.portOpen) app.streamActive = true;
      else if (app.mode !== 'stream') app.streamActive = false;
      renderModeUi();
    } else {
      updatePrintUi();
    }

    updateStepper();
    scheduleMobilePrintDock();

    if (options.announce !== false) {
      $('stepAnnouncement').textContent = `Шаг ${step} из 3. ${STEP_INFO[step].label}. ${STEP_INFO[step].announcement}`;
    }

    if (options.scroll !== false) window.scrollTo({ top: 0, behavior: 'auto' });
    if (options.focus !== false) setTimeout(() => focusForStep(step), 40);
    return true;
  }

  function renderModeBadges() {
    $('modeBadgeSingle').hidden = !app.modePicked || app.lastMode !== 'single';
    $('modeBadgeStream').hidden = !app.modePicked || app.lastMode !== 'stream';
  }

  function renderModeUi() {
    const stream = app.mode === 'stream';
    if (!stream && voiceWanted) stopVoice(false);

    $('modeKicker').textContent = stream ? 'Быстрая фасовка' : 'Одна этикетка';
    $('weightLabel').textContent = stream ? 'Вес следующей порции' : 'Вес порции';
    $('printBtnLabel').textContent = stream ? 'Печать и следующий' : 'Печать';
    $('streamStrip').hidden = !stream;
    $('voiceCard').hidden = !stream;
    updateStreamUi();
    updatePrintUi();
    updateVoiceButton();
  }

  function updateStreamUi() {
    const stream = app.mode === 'stream';
    const active = stream && app.streamActive;

    $('streamStrip').classList.toggle('is-paused', stream && !app.streamActive);
    $('streamStatusText').textContent = active
      ? 'Поток активен · введите вес и нажмите Enter'
      : stream
        ? 'Поток на паузе'
        : '';
    $('streamToggleBtn').textContent = active ? 'Пауза' : 'Продолжить';
    $('streamDot').className = `status-dot${active ? ' is-live' : ''}`;

    $('weightInput').disabled = stream && !app.streamActive;
    $('weightHelpText').textContent = !stream
      ? 'Например, 1350 г.'
      : active
        ? 'Например, 1350 г. Поле очистится.'
        : 'Нажмите «Продолжить», чтобы печатать.';
    $('printCaption').textContent = !stream
      ? 'Этикетка отправится на подключённый принтер.'
      : active
        ? 'Поле очистится после отправки.'
        : 'Поток на паузе.';
  }

  function updatePrintUi() {
    const total = app.queue.length + (app.isPrinting ? 1 : 0);
    $('queueChip').hidden = total === 0;
    $('queueCount').textContent = String(total);
    $('printBtn').disabled = !app.portOpen ||
      (app.mode === 'stream' && !app.streamActive);
    $('printBtn').setAttribute('aria-busy', app.isPrinting ? 'true' : 'false');

    $('mobilePrintBtnLabel').textContent = $('printBtnLabel').textContent;
    $('mobilePrintBtn').disabled = $('printBtn').disabled;
    $('mobilePrintBtn').setAttribute('aria-busy', app.isPrinting ? 'true' : 'false');

    updateCalibrationState();
  }

  function setMobilePrintDockVisible(visible) {
    $('mobilePrintDock').hidden = !visible;
    $('printActions').inert = visible;

    if (visible) $('printActions').setAttribute('aria-hidden', 'true');
    else $('printActions').removeAttribute('aria-hidden');
  }

  function getKeyboardInset() {
    if (!window.visualViewport) return 0;
    return Math.max(
      0,
      Math.round(window.innerHeight - window.visualViewport.height - window.visualViewport.offsetTop)
    );
  }

  function updateMobilePrintDock() {
    const keyboardInset = getKeyboardInset();
    document.documentElement.style.setProperty('--keyboard-inset', `${keyboardInset}px`);

    const mobile = window.matchMedia('(max-width: 680px)').matches;
    const active = document.activeElement;
    const editing = !!(active && active.closest('#step3') && active.matches('input[type="text"]'));
    const show = mobile && app.step === 3 && (keyboardInset > 120 || editing);

    if (show) {
      clearTimeout(dockHideTimer);
      dockHideTimer = null;
      setMobilePrintDockVisible(true);
      return;
    }

    if (app.step !== 3) {
      clearTimeout(dockHideTimer);
      dockHideTimer = null;
      setMobilePrintDockVisible(false);
      return;
    }

    if ($('mobilePrintDock').hidden) {
      setMobilePrintDockVisible(false);
      return;
    }

    if (!dockHideTimer) {
      dockHideTimer = setTimeout(() => {
        dockHideTimer = null;
        const activeNow = document.activeElement;
        const editingNow = !!(activeNow && activeNow.closest('#step3') && activeNow.matches('input[type="text"]'));
        if (app.step !== 3 || (!editingNow && getKeyboardInset() <= 120)) {
          setMobilePrintDockVisible(false);
        }
      }, 220);
    }
  }

  function scheduleMobilePrintDock() {
    if (dockRaf) return;
    dockRaf = requestAnimationFrame(() => {
      dockRaf = 0;
      updateMobilePrintDock();
    });
  }

  function toggleStream() {
    if (app.mode !== 'stream' || !app.portOpen) return;

    if (app.streamActive) {
      app.streamActive = false;
      stopVoice(false);
      updateStreamUi();
      updatePrintUi();
      updateVoiceButton();
      notify('Поток на паузе');
    } else {
      app.streamActive = true;
      updateStreamUi();
      updatePrintUi();
      updateVoiceButton();
      $('weightInput').focus();
    }
  }

  function chooseMode(mode) {
    if (mode !== 'single' && mode !== 'stream') return;
    if (!app.portOpen) {
      notify('Сначала подключите принтер', true);
      goToStep(1, { focus: true });
      return;
    }

    if (app.mode !== mode) {
      app.streamActive = false;
      stopVoice(false);
      $('weightInput').value = '';
      clearWeightError();
      updatePreview();
    }

    app.mode = mode;
    app.modeChosen = true;
    app.modePicked = true;
    app.lastMode = mode;
    saveSettings();
    renderModeBadges();
    goToStep(3, { force: true, focus: true });
  }

  /* ------------------------------------------------------------------
     Connection UI
     ------------------------------------------------------------------ */

  function updateCompatibilityNote() {
    let hint;
    let note;
    let warning = false;

    if (!window.isSecureContext) {
      hint = 'Для Bluetooth-принтера откройте сайт по HTTPS.';
      note = 'Web Serial работает только в защищённом контексте. Опубликуйте сайт на HTTPS.';
      warning = true;
    } else if (!app.serialSupported) {
      hint = 'Этот браузер не поддерживает Web Serial. Нужен Chrome на компьютере или Android.';
      note = 'Для подключения принтера нужен Chrome с Web Serial и HTTPS (или localhost).';
      warning = true;
    } else {
      hint = 'Сопрягите принтер в настройках Bluetooth устройства — дальше сайт подключится к нему сам.';
      note = 'Настройки и история остаются в этом браузере. Нужен Chrome с Web Serial и HTTPS (или localhost).';
    }

    const hintText = $('printerHint').querySelector('span');
    if (hintText) hintText.textContent = hint;
    $('printerHint').classList.toggle('is-warning', warning);
    $('compatNote').textContent = note;
    $('compatNote').classList.toggle('is-warning', warning);
  }

  function renderConnection() {
    const connected = app.connection === 'connected' && app.portOpen;
    const connecting = app.connection === 'connecting';
    const errored = app.connection === 'error';

    updateCompatibilityNote();

    const box = $('connectBox');
    box.dataset.state = connected ? 'connected' : connecting ? 'connecting' : errored ? 'error' : 'idle';

    if (connected) {
      $('connectTitle').textContent = 'Принтер подключён';
      $('connectNote').textContent = connectionSummaryText();
    } else if (connecting) {
      $('connectTitle').textContent = 'Подключаемся…';
      $('connectNote').textContent = app.connectingPicker
        ? 'Выберите принтер в системном окне браузера.'
        : 'Открываем сохранённый порт принтера.';
    } else if (errored) {
      $('connectTitle').textContent = 'Не удалось подключиться';
      $('connectNote').textContent = 'Проверьте, что принтер включён и сопряжён в Bluetooth, затем повторите.';
    } else {
      $('connectTitle').textContent = 'Принтер не подключён';
      $('connectNote').textContent = app.idleNote ||
        (app.savedPorts.length
          ? 'Разрешение сохранено. Подключение займёт пару секунд.'
          : 'Включите принтер и нажмите «Подключить».');
    }

    $('connectError').hidden = !app.connectErrorText || connected || connecting;
    $('connectError').textContent = app.connectErrorText;

    $('connectBtn').hidden = connected;
    $('resumeBtn').hidden = !connected;
    $('disconnectBtn').hidden = !connected;
    $('otherPortBtn').hidden = !(
      app.serialSupported &&
      app.savedPorts.length > 0 &&
      !connected &&
      !connecting
    );

    $('connectBtn').disabled = connecting || !app.serialSupported;
    $('connectSpinner').hidden = !connecting;

    if (connecting) $('connectBtnLabel').textContent = 'Подключение…';
    else if (errored) $('connectBtnLabel').textContent = 'Повторить';
    else if (app.savedPorts.length) $('connectBtnLabel').textContent = 'Подключить снова';
    else $('connectBtnLabel').textContent = 'Подключить принтер';

    const chip = $('headerDeviceChip');
    const dot = $('headerDot');
    const chipText = $('headerDeviceText');
    chip.classList.toggle('is-connected', connected);
    chip.classList.toggle('is-error', errored);
    dot.className = 'status-dot';
    if (connected) dot.classList.add('is-connected');
    else if (connecting) dot.classList.add('is-connecting');
    else if (errored) dot.classList.add('is-error');

    const chipLabel = connected
      ? 'Принтер подключён'
      : connecting
        ? 'Подключение к принтеру'
        : errored
          ? 'Нет связи с принтером'
          : 'Принтер не подключён';
    chipText.textContent = chipLabel;
    chip.setAttribute('aria-label', `${chipLabel}. Перейти к подключению`);
    chip.title = chipLabel;

    updateStepper();
    updatePrintUi();
    updateVoiceButton();
  }

  function clearConnectError() {
    app.connectErrorText = '';
  }

  function connectFailureMessage(error) {
    const name = error && error.name;
    if (name === 'SecurityError' || name === 'NotAllowedError') {
      return 'Браузер не разрешил доступ к порту. Разрешите подключение и повторите.';
    }
    if (name === 'NotFoundError') {
      return 'Принтер не найден. Проверьте, что он включён и сопряжён в Bluetooth.';
    }
    if (name === 'NetworkError') {
      return 'Не удалось открыть порт. Проверьте, что принтер включён и не занят другим приложением.';
    }
    if (name === 'NotSupportedError') {
      return 'Этот браузер не поддерживает Web Serial. Нужен Chrome с Web Serial и HTTPS (или localhost).';
    }
    if (name === 'InvalidStateError') {
      return 'Порт уже открыт. Отключите принтер в системе и повторите.';
    }
    const message = error && error.message ? String(error.message) : '';
    return message
      ? `Не удалось подключиться: ${message}`
      : 'Проверьте питание и Bluetooth, затем повторите.';
  }

  function handleConnectFailure(error) {
    app.connection = 'error';
    app.port = null;
    app.portOpen = false;
    app.activeBaud = null;
    app.connectErrorText = connectFailureMessage(error);
    renderConnection();
    notify('Не удалось подключиться', true);
  }

  function attachPort(port) {
    if (attachedPorts.has(port)) return;
    attachedPorts.add(port);
    port.addEventListener('disconnect', () => {
      if (app.manualDisconnect) return;
      if (app.port === port || app.portOpen) {
        handleConnectionLost('Связь с принтером потеряна. Проверьте питание и Bluetooth.');
      }
    });
  }

  function scheduleAdvanceToMode() {
    clearTimeout(app.advanceTimer);
    app.advanceTimer = setTimeout(() => {
      if (app.portOpen && app.step === 1 && !$('settingsDialog').open) {
        goToStep(2, { focus: true });
      }
    }, 520);
  }

  async function openPort(port) {
    app.connection = 'connecting';
    app.connectingPicker = false;
    app.connectErrorText = '';
    app.idleNote = '';
    renderConnection();

    try {
      if (!port.readable && !port.writable) {
        await port.open({ baudRate: getBaud(), bufferSize: 4096 });
      }
      attachPort(port);

      app.port = port;
      app.portOpen = true;
      app.activeBaud = getBaud();
      app.connection = 'connected';
      app.connectErrorText = '';
      app.idleNote = '';
      if (!app.savedPorts.includes(port)) app.savedPorts.unshift(port);

      renderConnection();
      notify('Принтер подключён');
      scheduleAdvanceToMode();
      return true;
    } catch (error) {
      try {
        if (port.readable || port.writable) await port.close();
      } catch (closeError) {
        // Ignore close errors after a failed open.
      }
      app.port = null;
      app.portOpen = false;
      app.activeBaud = null;
      throw error;
    }
  }

  async function openSavedPort(port, { auto = false } = {}) {
    try {
      await openPort(port);
    } catch (error) {
      if (auto) {
        app.connection = 'idle';
        app.portOpen = false;
        app.port = null;
        app.activeBaud = null;
        app.idleNote = error && (error.name === 'SecurityError' || error.name === 'NotAllowedError')
          ? 'Нажмите «Подключить снова» — браузеру нужно ваше подтверждение.'
          : 'Сохранённый принтер не отвечает. Проверьте питание и нажмите «Подключить снова».';
        renderConnection();
      } else {
        handleConnectFailure(error);
      }
    }
  }

  async function requestPrinterPort() {
    if (!app.serialSupported) {
      handleConnectFailure({ name: 'NotSupportedError' });
      return;
    }

    app.connection = 'connecting';
    app.connectingPicker = true;
    app.connectErrorText = '';
    app.idleNote = '';
    renderConnection();

    let port;
    try {
      port = await navigator.serial.requestPort();
    } catch (error) {
      app.connectingPicker = false;
      app.connection = 'idle';
      if (error && error.name === 'NotFoundError') {
        app.idleNote = 'Выбор принтера отменён.';
        renderConnection();
      } else {
        handleConnectFailure(error);
      }
      return;
    }

    app.connectingPicker = false;
    await openSavedPort(port, { auto: false });
  }

  async function connectPrinter() {
    if (app.connection === 'connecting' || app.portOpen) return;
    clearConnectError();
    app.idleNote = '';

    if (!app.serialSupported) {
      handleConnectFailure({ name: 'NotSupportedError' });
      return;
    }

    if (app.savedPorts.length) {
      await openSavedPort(app.savedPorts[0], { auto: false });
    } else {
      await requestPrinterPort();
    }
  }

  async function disconnectPrinter() {
    clearTimeout(app.advanceTimer);
    app.manualDisconnect = true;
    app.streamActive = false;
    stopVoice(false);
    app.queue.length = 0;

    const port = app.port;
    app.port = null;
    app.portOpen = false;
    app.activeBaud = null;
    app.connection = 'idle';
    app.connectErrorText = '';
    app.idleNote = 'Принтер отключён.';
    app.modeChosen = false;

    if (app.step !== 1) goToStep(1, { focus: true });
    renderConnection();
    updatePrintUi();
    notify('Принтер отключён');

    try {
      if (port) await port.close();
    } catch (error) {
      // The port may already be closed by the system.
    }
    app.manualDisconnect = false;
  }

  function handleConnectionLost(message) {
    if (app.connection === 'error' && !app.portOpen) return;
    if (!app.portOpen) return;

    const stalePort = app.port;
    clearTimeout(app.advanceTimer);
    app.streamActive = false;
    stopVoice(false);
    app.queue.length = 0;
    app.port = null;
    app.portOpen = false;
    app.activeBaud = null;
    app.connection = 'error';
    app.connectErrorText = message;
    app.idleNote = '';
    app.modeChosen = false;

    if (stalePort) {
      try {
        stalePort.close().catch(() => {});
      } catch (error) {
        // Ignore.
      }
    }

    if (app.step !== 1) goToStep(1, { focus: true });
    renderConnection();
    updatePrintUi();
    notify('Связь с принтером потеряна', true);
  }

  async function setupSerial() {
    if (!app.serialSupported) {
      renderConnection();
      return;
    }

    try {
      navigator.serial.addEventListener('disconnect', (event) => {
        if (app.manualDisconnect) return;
        if (event.port && app.port && event.port !== app.port) return;
        if (!app.portOpen) return;
        handleConnectionLost('Связь с принтером потеряна. Проверьте питание и Bluetooth.');
      });
    } catch (error) {
      // Ignore event registration errors.
    }

    try {
      const ports = await navigator.serial.getPorts();
      if (Array.isArray(ports)) {
        app.savedPorts = ports;
        renderConnection();
      }
    } catch (error) {
      return;
    }

    if (app.savedPorts.length && $('autoReconnect').checked && !app.autoConnectAttempt) {
      app.autoConnectAttempt = true;
      await openSavedPort(app.savedPorts[0], { auto: true });
    }
  }

  /* ------------------------------------------------------------------
     Weight and print actions
     ------------------------------------------------------------------ */

  function isValidWeight(value) {
    return Number.isInteger(value) && value >= 1 && value <= MAX_WEIGHT;
  }

  function showWeightError(message) {
    const error = $('weightError');
    error.textContent = message;
    error.hidden = false;
    $('weightInput').setAttribute('aria-invalid', 'true');
    $('weightInputWrap').classList.add('has-error');
    $('weightInput').focus();
  }

  function clearWeightError() {
    const error = $('weightError');
    error.hidden = true;
    error.textContent = '';
    $('weightInput').removeAttribute('aria-invalid');
    $('weightInputWrap').classList.remove('has-error');
  }

  function showPrintError(message) {
    $('printError').textContent = message;
    $('printError').hidden = false;
  }

  function clearPrintError() {
    $('printError').hidden = true;
    $('printError').textContent = '';
  }

  function onWeightInput() {
    const input = $('weightInput');
    let digits = input.value.replace(/\D+/g, '').slice(0, 6);
    digits = digits.replace(/^0+(?=\d)/, '');
    if (input.value !== digits) input.value = digits;

    if (digits && Number(digits) > MAX_WEIGHT) {
      showWeightError('Максимум 99 999 г.');
    } else {
      clearWeightError();
    }
    updatePreview();
  }

  function handlePrint() {
    clearPrintError();

    if (!app.portOpen) {
      notify('Сначала подключите принтер', true);
      goToStep(1, { focus: true });
      return;
    }

    if (app.mode === 'stream' && !app.streamActive) {
      notify('Сначала снимите поток с паузы', true);
      return;
    }

    const raw = $('weightInput').value.trim();
    if (!raw) {
      showWeightError('Введите вес порции.');
      return;
    }

    const value = Number(raw);
    if (!isValidWeight(value)) {
      showWeightError(value < 1 ? 'Вес должен быть больше нуля.' : 'Максимум 99 999 г.');
      return;
    }

    clearWeightError();

    if (app.mode === 'single') {
      const now = Date.now();
      if (now - app.lastSinglePrintAt < 650) return;
      app.lastSinglePrintAt = now;
    }

    if (enqueuePrint(value, app.mode === 'stream' ? 'stream' : 'single')) {
      if (app.mode === 'stream') {
        $('weightInput').value = '';
        updatePreview();
        $('weightInput').focus();
      }
    }
  }

  function enqueuePrint(grams, source) {
    const value = Number(grams);
    if (!isValidWeight(value)) {
      showWeightError('Введите целое число от 1 до 99 999.');
      return false;
    }
    if (!app.portOpen) {
      notify('Сначала подключите принтер', true);
      return false;
    }

    const product = getProduct();
    if (!product.name || !product.name.trim()) {
      notify('Введите название продукта', true);
      return false;
    }

    app.queue.push({ product, grams: value, source });
    updatePrintUi();
    processQueue();
    return true;
  }

  function addHistory(product, grams, source) {
    app.history.unshift({
      product: `${product.name}${product.subtype ? ' · ' + product.subtype : ''}`.slice(0, 80),
      grams: Number(grams),
      ts: Date.now(),
      source
    });
    if (app.history.length > 8) app.history.pop();
    persistHistory();
    renderHistory();
  }

  function historyTime(ts) {
    const date = new Date(ts);
    const today = new Date();
    const sameDay = date.toDateString() === today.toDateString();
    return new Intl.DateTimeFormat('ru-RU', sameDay
      ? { hour: '2-digit', minute: '2-digit' }
      : { day: '2-digit', month: '2-digit' }
    ).format(date);
  }

  function renderHistoryInto(list) {
    list.textContent = '';

    if (!app.history.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-clock"></use></svg><span>Здесь появятся напечатанные этикетки</span>';
      list.append(empty);
      return;
    }

    app.history.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'history-item';

      const desc = document.createElement('span');
      desc.className = 'desc';
      desc.textContent = `${item.product} · ${fmtGrams(item.grams)} г`;

      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = historyTime(item.ts);

      row.append(desc, meta);
      list.append(row);
    });
  }

  function renderHistory() {
    renderHistoryInto($('historyList'));
    renderHistoryInto($('historyDialogList'));

    const empty = app.history.length === 0;
    $('clearHistoryBtn').hidden = empty;
    $('clearHistoryDialogBtn').hidden = empty;
  }

  function clearHistory() {
    app.history.length = 0;
    persistHistory();
    renderHistory();
    notify('История очищена');
  }

  function openHistoryDialog() {
    const dialog = $('historyDialog');
    renderHistory();
    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  function closeHistoryDialog() {
    const dialog = $('historyDialog');
    if (typeof dialog.close === 'function') {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
    }
  }

  function updateCalibrationState() {
    const mode = $('mediaSenseMode').value;
    $('alignMediaBtn').disabled = !app.portOpen ||
      app.isPrinting ||
      app.queue.length > 0 ||
      mode === 'continuous';
  }

  /* ------------------------------------------------------------------
     Print engine — CPCL / TSPL
     ------------------------------------------------------------------ */

  function getPrintAreaMm() {
    const area = readPrintArea();
    if (!area.valid) {
      throw new Error('Проверьте размер области печати: ширина 10–104 мм, высота 10–200 мм.');
    }
    return { widthMm: area.widthMm, heightMm: area.heightMm };
  }

  function makePrintCanvas(product, grams) {
    const dpi = getDpi();
    const dotsPerMm = dpi / 25.4;
    const { widthMm, heightMm } = getPrintAreaMm();
    const width = Math.max(1, Math.round(widthMm * dotsPerMm));
    const height = Math.max(1, Math.round(heightMm * dotsPerMm));
    const paddedWidth = Math.ceil(width / 8) * 8;

    const canvas = document.createElement('canvas');
    canvas.width = paddedWidth;
    canvas.height = height;
    drawLabel(canvas, product, grams, formatDate());

    return {
      canvas,
      width,
      height,
      paddedWidth,
      widthMm,
      heightMm,
      cpclDpi: dpi === 300 ? 300 : 200,
      dpi
    };
  }

  function canvasToEgHex(canvas, paddedWidth, height) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const image = ctx.getImageData(0, 0, paddedWidth, height).data;
    const byteWidth = paddedWidth / 8;
    const rows = new Array(height);
    let offset = 0;

    for (let y = 0; y < height; y++) {
      let row = '';
      for (let bx = 0; bx < byteWidth; bx++) {
        let byte = 0;
        for (let bit = 0; bit < 8; bit++) {
          const x = bx * 8 + bit;
          const i = (y * paddedWidth + x) * 4;
          const luminance = (image[i] * 299 + image[i + 1] * 587 + image[i + 2] * 114) / 1000;
          if (luminance < 160) byte |= (0x80 >> bit);
        }
        row += byte.toString(16).padStart(2, '0').toUpperCase();
      }
      rows[y] = row;
      offset += row.length;
    }
    return rows.join('');
  }

  function getMediaSenseCommand() {
    const mode = $('mediaSenseMode').value;
    if (mode === 'gap') return 'GAP-SENSE';
    if (mode === 'mark') return 'BAR-SENSE';
    return '';
  }

  function makeCpcl(product, grams) {
    const { canvas, width, height, paddedWidth, cpclDpi } = makePrintCanvas(product, grams);
    const byteWidth = paddedWidth / 8;
    const hex = canvasToEgHex(canvas, paddedWidth, height);
    const mediaSense = getMediaSenseCommand();

    return `! 0 ${cpclDpi} ${cpclDpi} ${height} 1\r\nPAGE-WIDTH ${width}\r\n${mediaSense ? mediaSense + '\r\n' : ''}LEFT\r\nEG ${byteWidth} ${height} 0 0 ${hex}\r\nFORM\r\nPRINT\r\n`;
  }

  function canvasToTsplBitmap(canvas, paddedWidth, height) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const rgba = ctx.getImageData(0, 0, paddedWidth, height).data;
    const rowBytes = paddedWidth / 8;
    const bitmap = new Uint8Array(rowBytes * height);
    let out = 0;

    for (let y = 0; y < height; y++) {
      for (let bx = 0; bx < rowBytes; bx++) {
        let value = 0xFF;
        for (let bit = 0; bit < 8; bit++) {
          const x = bx * 8 + bit;
          const i = (y * paddedWidth + x) * 4;
          const luminance = (rgba[i] * 299 + rgba[i + 1] * 587 + rgba[i + 2] * 114) / 1000;
          if (luminance < 160) value &= ~(0x80 >> bit);
        }
        bitmap[out++] = value & 0xFF;
      }
    }
    return bitmap;
  }

  function makeTspl(product, grams) {
    const { canvas, height, paddedWidth, widthMm, heightMm, dpi } = makePrintCanvas(product, grams);
    const bitmap = canvasToTsplBitmap(canvas, paddedWidth, height);
    const dotsPerMm = dpi / 25.4;
    const correctionMm = Number($('horizontalOffsetMm').value);

    if (!Number.isFinite(correctionMm) || correctionMm < -10 || correctionMm > 10) {
      throw new Error('Коррекция X должна быть от −10 до +10 мм');
    }

    const correctionDots = Math.round(correctionMm * dotsPerMm);
    const mediaMode = $('mediaSenseMode').value;
    const gapMm = Number($('mediaGapMm').value);

    if (!Number.isFinite(gapMm) || gapMm < 0 || gapMm > 25.4) {
      throw new Error('Зазор / метка должен быть от 0 до 25,4 мм');
    }

    let sensorCommand;
    if (mediaMode === 'gap') sensorCommand = `GAP ${gapMm.toFixed(1)} mm,0 mm\r\n`;
    else if (mediaMode === 'mark') sensorCommand = `BLINE ${gapMm.toFixed(1)} mm,0 mm\r\n`;
    else sensorCommand = 'GAP 0,0\r\n';

    const header = [
      `SIZE ${widthMm} mm,${heightMm} mm`,
      sensorCommand.trimEnd(),
      'DIRECTION 0,0',
      'REFERENCE 0,0',
      `SHIFT ${correctionDots},0`,
      'OFFSET 0 mm',
      'CLS',
      `BITMAP 0,0,${paddedWidth / 8},${height},0,`
    ].join('\r\n') + '\r\n';

    const prefix = new TextEncoder().encode(header);
    const suffix = new TextEncoder().encode('\r\nPRINT 1,1\r\n');
    const job = new Uint8Array(prefix.length + bitmap.length + suffix.length);
    job.set(prefix, 0);
    job.set(bitmap, prefix.length);
    job.set(suffix, prefix.length + bitmap.length);
    return job;
  }

  function makePrinterJob(product, grams) {
    if (selectedProtocol() === 'TSPL') return makeTspl(product, grams);
    return new TextEncoder().encode(makeCpcl(product, grams));
  }

  async function writePrinterBytes(bytes) {
    if (!app.port || !app.portOpen || !app.port.writable) {
      throw new Error('Нет активного соединения с принтером');
    }
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('Данные печати должны быть Uint8Array');
    }

    const writer = app.port.writable.getWriter();
    try {
      const chunkSize = 4096;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        await writer.write(bytes.subarray(i, Math.min(i + chunkSize, bytes.length)));
      }
    } finally {
      writer.releaseLock();
    }
  }

  async function processQueue() {
    if (app.isPrinting || !app.portOpen) return;

    app.isPrinting = true;
    updatePrintUi();

    while (app.queue.length && app.portOpen) {
      const job = app.queue.shift();
      updatePrintUi();

      try {
        const payload = makePrinterJob(job.product, job.grams);
        await writePrinterBytes(payload);
        addHistory(job.product, job.grams, job.source);
        playPrintCompleteSound();

        if (job.source === 'single' && app.mode === 'single' && app.step === 3) {
          const input = $('weightInput');
          if (input.value.trim() === String(job.grams)) {
            input.focus({ preventScroll: true });
            input.select();
          }
        }

        notify(
          `Отправлено: ${job.product.name}${job.product.subtype ? ' · ' + job.product.subtype : ''} · ${fmtGrams(job.grams)} г`,
          false,
          job.source === 'stream' || job.source === 'voice' ? 1500 : 2800
        );
      } catch (error) {
        app.queue.length = 0;
        const message = error && error.message ? error.message : String(error);

        if (!app.portOpen || /соединен|port|writable|writer/i.test(message)) {
          handleConnectionLost(`Ошибка печати: ${message}`);
        } else {
          showPrintError(`Не удалось напечатать: ${message}`);
          notify('Ошибка печати', true);
        }
        break;
      }
    }

    app.isPrinting = false;
    updatePrintUi();
  }

  async function alignMediaToLabelStart() {
    if (!app.portOpen) {
      showSettingsStatus('Сначала подключите принтер.', 'error');
      return;
    }
    if (app.isPrinting || app.queue.length) {
      showSettingsStatus('Дождитесь окончания печати и опустошения очереди.', 'warn');
      return;
    }

    const mode = $('mediaSenseMode').value;
    if (mode === 'continuous') {
      showSettingsStatus('Для непрерывной ленты калибровка датчика не нужна.', 'warn');
      return;
    }

    let command;
    if (selectedProtocol() === 'TSPL') {
      command = mode === 'mark' ? 'BLINEDETECT\r\n' : 'GAPDETECT\r\n';
    } else {
      const sensorCommand = mode === 'mark' ? 'BAR-SENSE' : 'GAP-SENSE';
      command = `!UTILITIES\r\n${sensorCommand}\r\n!IN-MILLIMETERS\r\nSETFF 65 2.5\r\nPRINT\r\n`;
    }

    $('alignMediaBtn').disabled = true;
    try {
      await writePrinterBytes(new TextEncoder().encode(command));
      const message = selectedProtocol() === 'TSPL'
        ? 'Команда калибровки TSPL отправлена.'
        : 'Команда выравнивания CPCL отправлена.';
      $('alignHelp').textContent = message;
      showSettingsStatus(message, 'success');
    } catch (error) {
      const message = `Ошибка калибровки: ${error.message || error}`;
      $('alignHelp').textContent = message;
      showSettingsStatus(message, 'error');
    } finally {
      updateCalibrationState();
    }
  }

  /* ------------------------------------------------------------------
     Settings UI
     ------------------------------------------------------------------ */

  function updateProtocolUi() {
    const tspl = selectedProtocol() === 'TSPL';
    $('protocolNote').textContent = tspl
      ? 'TSPL/TSPL2: растр и коррекция положения командой SHIFT.'
      : 'CPCL: растровая печать с X=0. Подходит для большинства Bluetooth-принтеров.';

    $('horizontalOffsetMm').disabled = !tspl;

    const correctionMm = numberOr($('horizontalOffsetMm').value, -4.5);
    const dpi = getDpi();
    const correctionDots = Math.round(correctionMm * dpi / 25.4);

    $('offsetNote').textContent = tspl
      ? `Будет отправлено SHIFT ${correctionDots},0 (${fmtMm(correctionMm)} мм; ${dpi} dpi).`
      : 'Коррекция X для CPCL отключена: команда не перемещает начало печати влево.';

    $('alignHelp').textContent = tspl
      ? 'GAPDETECT / BLINEDETECT калибрует датчик, но не исправляет механическое положение направляющих.'
      : 'SETFF ищет следующую метку или зазор. Горизонтальный сдвиг CPCL не корректирует.';
    $('alignMediaBtn').textContent = tspl ? 'Калибровать датчик TSPL' : 'Выровнять ленту CPCL';

    updateProfileSummary();
    updateCalibrationState();
  }

  function commitPrintArea() {
    if (!syncPrintAreaUi()) {
      $('printWidthMm').value = String(app.lastValidArea.widthMm);
      $('printHeightMm').value = String(app.lastValidArea.heightMm);
      syncPrintAreaUi();
      showSettingsStatus('Размер вне допустимого диапазона. Возвращён последний корректный.', 'error');
    }
    saveSettings();
  }

  function openSettings() {
    clearSettingsStatus();
    const dialog = $('settingsDialog');
    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  function closeSettings() {
    const dialog = $('settingsDialog');
    if (typeof dialog.close === 'function') {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
      persistSettingsNow();
      updateProfileSummary();
    }
  }

  function handleProtocolChange() {
    const next = selectedProtocol();

    if (app.isPrinting || app.queue.length > 0) {
      $(app.protocolPrev === 'TSPL' ? 'protocolTspl' : 'protocolCpcl').checked = true;
      showSettingsStatus('Дождитесь окончания очереди, чтобы сменить протокол.', 'warn');
      updateProtocolUi();
      return;
    }

    app.protocolPrev = next;
    updateProtocolUi();
    saveSettings();
    showSettingsStatus(
      next === 'TSPL' ? 'Выбран протокол TSPL / TSPL2.' : 'Выбран протокол CPCL.',
      'success'
    );
  }

  /* ------------------------------------------------------------------
     Voice control
     ------------------------------------------------------------------ */

  function speechApiAvailable() {
    return ('SpeechRecognition' in window) || ('webkitSpeechRecognition' in window);
  }

  function getFeedbackAudioContext() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    if (!feedbackAudioContext) {
      try {
        feedbackAudioContext = new AudioContextClass();
      } catch (error) {
        logVoice(`Не удалось создать аудиоконтекст для звукового оповещения: ${error.message || error}`, 'warn');
        return null;
      }
    }
    return feedbackAudioContext;
  }

  function playPrintCompleteSound() {
    const context = getFeedbackAudioContext();
    if (!context) return;

    const playTone = () => {
      try {
        const startAt = context.currentTime;
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(880, startAt);
        oscillator.frequency.setValueAtTime(1174.66, startAt + 0.11);
        gain.gain.setValueAtTime(0.0001, startAt);
        gain.gain.exponentialRampToValueAtTime(0.16, startAt + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, startAt + 0.26);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.start(startAt);
        oscillator.stop(startAt + 0.28);
      } catch (error) {
        logVoice(`Не удалось воспроизвести звук завершения печати: ${error.message || error}`, 'warn');
      }
    };

    if (context.state === 'suspended' && typeof context.resume === 'function') {
      context.resume().then(playTone).catch((error) => {
        logVoice(`Не удалось включить звук завершения печати: ${error.message || error}`, 'warn');
      });
    } else {
      playTone();
    }
  }

  function selectRussianSpeechVoice(synth) {
    if (!synth || typeof synth.getVoices !== 'function') return null;
    const voices = synth.getVoices() || [];
    const russian = voices.filter((voice) => /^ru(?:[-_]|$)/i.test(voice.lang || ''));
    if (!russian.length) return null;

    const score = (voice) => {
      const name = `${voice.name || ''} ${voice.voiceURI || ''}`.toLowerCase();
      let value = 0;
      if (/natural|neural|premium|enhanced/.test(name)) value += 60;
      if (/google/.test(name)) value += 50;
      if (/yandex|alena|alyona|milena|svetlana|dmitry|pavel/.test(name)) value += 25;
      if (voice.localService === false) value += 10;
      if (voice.default) value += 2;
      if (/irina|ekaterina|elena|espeak/.test(name)) value -= 15;
      return value;
    };

    return russian.slice().sort((a, b) => score(b) - score(a))[0];
  }

  function speakVoiceFeedback(text) {
    if (!('speechSynthesis' in window) || !('SpeechSynthesisUtterance' in window)) {
      logVoice('Голосовое оповещение недоступно: Speech Synthesis API не поддерживается', 'warn');
      return;
    }

    const synth = window.speechSynthesis;
    const requestId = ++speechFeedbackRequest;

    const speak = (voice) => {
      if (requestId !== speechFeedbackRequest) return;
      try {
        if (typeof synth.cancel === 'function') synth.cancel();
        const utterance = new window.SpeechSynthesisUtterance(text);
        if (voice) utterance.voice = voice;
        utterance.lang = voice && voice.lang ? voice.lang : 'ru-RU';
        utterance.rate = 1.04;
        utterance.pitch = 1;
        utterance.volume = 1;
        utterance.onerror = (event) => {
          logVoice(`Ошибка голосового оповещения: ${event.error || 'unknown'}`, 'warn');
        };
        synth.speak(utterance);
        logVoice(`Голосовое оповещение${voice ? ` (${voice.name})` : ''}: «${text}»`);
      } catch (error) {
        logVoice(`Не удалось запустить голосовое оповещение: ${error.message || error}`, 'warn');
      }
    };

    const voices = typeof synth.getVoices === 'function' ? (synth.getVoices() || []) : [];
    const initialVoice = selectRussianSpeechVoice(synth);
    if (initialVoice || voices.length > 0) {
      speak(initialVoice);
      return;
    }

    if (typeof synth.addEventListener === 'function') {
      let settled = false;
      let timer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        synth.removeEventListener('voiceschanged', onVoicesChanged);
        speak(selectRussianSpeechVoice(synth));
      };
      const onVoicesChanged = () => {
        if (selectRussianSpeechVoice(synth)) finish();
      };
      synth.addEventListener('voiceschanged', onVoicesChanged);
      timer = setTimeout(finish, 400);
    } else {
      speak(null);
    }
  }

  function setVoiceState(text, kind = '') {
    const state = $('voiceState');
    state.textContent = text;
    if (kind) state.dataset.kind = kind;
    else delete state.dataset.kind;
  }

  function logVoice(message, level = 'info') {
    const time = new Intl.DateTimeFormat('ru-RU', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).format(new Date());

    const entry = { time, level, message: String(message) };
    voiceLogItems.push(entry);
    if (voiceLogItems.length > 120) voiceLogItems.shift();

    const log = $('voiceLog');
    const line = document.createElement('div');
    line.className = `voice-log-line ${level}`;
    line.textContent = `[${time}] ${message}`;
    log.appendChild(line);
    while (log.children.length > 120) log.removeChild(log.firstChild);
    log.scrollTop = log.scrollHeight;
    $('voiceLogCount').textContent = `${voiceLogItems.length} событий`;

    const method = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info';
    console[method](`[Voice ${time}] ${message}`);
  }

  function getVoiceEnvironmentSummary(permissionState = 'не проверено') {
    const recognitionName = window.SpeechRecognition
      ? 'SpeechRecognition'
      : window.webkitSpeechRecognition
        ? 'webkitSpeechRecognition'
        : 'нет';
    return `API: ${recognitionName}; HTTPS: ${window.isSecureContext ? 'да' : 'нет'}; интернет: ${navigator.onLine ? 'есть' : 'нет'}; getUserMedia: ${navigator.mediaDevices && navigator.mediaDevices.getUserMedia ? 'доступен' : 'нет'}; микрофон: ${permissionState}; вкладка: ${document.hidden ? 'скрыта' : 'активна'}`;
  }

  async function refreshVoiceDiagnostics(writeLog = false) {
    let permissionState = 'не поддерживается';

    if (navigator.permissions && navigator.permissions.query) {
      try {
        const permission = await navigator.permissions.query({ name: 'microphone' });
        permissionState = permission.state;
        if (!permission.__voiceLogBound) {
          permission.addEventListener('change', () => {
            logVoice(
              `Разрешение микрофона изменилось: ${permission.state}`,
              permission.state === 'denied' ? 'error' : 'info'
            );
            $('voiceDiagnosticsSummary').textContent = getVoiceEnvironmentSummary(permission.state);
          });
          permission.__voiceLogBound = true;
        }
      } catch (error) {
        permissionState = `проверка недоступна (${error.name || error.message})`;
      }
    }

    const summary = getVoiceEnvironmentSummary(permissionState);
    $('voiceDiagnosticsSummary').textContent = summary;
    if (writeLog) {
      logVoice(summary, speechApiAvailable() && window.isSecureContext ? 'success' : 'warn');
    }
    return permissionState;
  }

  function updateVoiceButton() {
    const supported = speechApiAvailable();
    const disabled = !supported || !app.portOpen || !app.streamActive;
    const toggle = $('voiceToggleBtn');
    const quickToggle = $('quickVoiceToggleBtn');
    toggle.textContent = voiceWanted ? 'Выключить микрофон' : 'Включить микрофон';
    toggle.disabled = disabled;
    quickToggle.disabled = disabled;
    quickToggle.classList.toggle('is-active', voiceWanted);
    quickToggle.setAttribute('aria-pressed', voiceWanted ? 'true' : 'false');
    quickToggle.setAttribute('aria-label', voiceWanted ? 'Выключить микрофон' : 'Включить микрофон');
    quickToggle.title = voiceWanted ? 'Выключить микрофон' : 'Включить микрофон';
    const override = $('voiceProductOverride');
    const overrideOption = $('voiceOverrideOption');
    override.disabled = !voiceWanted;
    overrideOption.classList.toggle('is-disabled', !voiceWanted);
    overrideOption.title = voiceWanted ? '' : 'Включите микрофон, чтобы менять продукт голосом';
    $('voiceSupportNote').hidden = supported;
    if (!supported) setVoiceState('Недоступно в браузере', 'error');
  }

  function startVoice(options = {}) {
    if (!speechApiAvailable()) {
      logVoice('Запуск невозможен: Web Speech API не найден в этом браузере', 'error');
      notify('Распознавание речи недоступно в этом браузере', true);
      return;
    }
    if (!app.streamActive) {
      logVoice('Запуск отклонён: поток должен быть активен', 'warn');
      notify('Сначала снимите поток с паузы', true);
      return;
    }
    if (!app.portOpen) {
      logVoice('Запуск отклонён: принтер не подключён', 'error');
      notify('Сначала подключите принтер', true);
      return;
    }
    if (voiceWanted) return;

    voiceWanted = true;
    voiceRestartStreak = 0;
    voiceLastError = '';
    voiceAttemptHadSpeech = false;
    lastInterimTranscript = '';
    voiceCommandBuffer = '';
    voiceCommandBufferUpdatedAt = 0;
    clearTimeout(voiceCommandBufferTimer);
    clearTimeout(voiceRestartTimer);
    voiceSessionId++;

    if (options.openCard !== false) $('voiceCard').open = true;
    logVoice('Пользователь включил голосовой режим. Язык ru-RU, команда запуска: «напечатай».');
    logVoice(`Изменение продукта голосом: ${$('voiceProductOverride').checked ? 'разрешено' : 'запрещено'}`);
    logVoice(`User-Agent: ${navigator.userAgent}`);
    logVoice(`Состояние: поток=${app.streamActive}; порт=${app.portOpen}; вкладка=${document.visibilityState}; online=${navigator.onLine}`);
    logVoice('Режим распознавания: continuous=true; финальные фрагменты объединяются до 7 секунд.');
    refreshVoiceDiagnostics(true);
    updateVoiceButton();
    startRecognitionSession(voiceSessionId);
  }

  function startRecognitionSession(sessionId) {
    if (!voiceWanted || sessionId !== voiceSessionId || !app.streamActive || !app.portOpen || document.hidden) {
      logVoice('Сессия распознавания не запущена: режим выключен, вкладка скрыта или нет соединения', 'warn');
      return;
    }
    if (recognition) {
      logVoice('Повторный запуск пропущен: экземпляр распознавания уже активен');
      return;
    }

    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    let current;
    try {
      current = new Recognition();
    } catch (error) {
      logVoice(`Не удалось создать SpeechRecognition: ${error.name || 'Error'}: ${error.message || error}`, 'error');
      voiceWanted = false;
      updateVoiceButton();
      return;
    }

    const attemptId = ++voiceRecognitionAttempt;
    recognition = current;
    voiceAttemptHadSpeech = false;
    voiceLastError = '';
    current.lang = 'ru-RU';
    current.continuous = true;
    current.interimResults = true;
    current.maxAlternatives = 3;
    logVoice(`Вызов recognition.start(), попытка ${attemptId}, режим ${sessionId}`);

    current.onstart = () => {
      if (recognition !== current) return;
      voiceActive = true;
      setVoiceState('Слушаю…', 'active');
      updateVoiceButton();
      logVoice(`Событие onstart: браузер начал распознавание (попытка ${attemptId})`, 'success');
    };
    current.onaudiostart = () => logVoice(`Событие onaudiostart: аудиозахват начат (попытка ${attemptId})`);
    current.onaudioend = () => logVoice(`Событие onaudioend: аудиозахват завершён (попытка ${attemptId})`);
    current.onsoundstart = () => logVoice(`Событие onsoundstart: обнаружен звук (попытка ${attemptId})`);
    current.onsoundend = () => logVoice(`Событие onsoundend: звук закончился (попытка ${attemptId})`);

    current.onspeechstart = () => {
      voiceAttemptHadSpeech = true;
      logVoice(`Событие onspeechstart: обнаружена речь (попытка ${attemptId})`, 'success');
    };
    current.onspeechend = () => logVoice(`Событие onspeechend: речь закончилась (попытка ${attemptId})`);
    current.onnomatch = (event) => {
      const alternatives = event.results && event.results.length ? event.results[event.results.length - 1] : null;
      logVoice(
        `Событие onnomatch: речь не распознана${alternatives && alternatives[0] ? `; вариант: ${alternatives[0].transcript}` : ''}`,
        'warn'
      );
    };

    current.onresult = (event) => {
      if (recognition !== current) return;

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const transcript = result[0] && result[0].transcript ? result[0].transcript.trim() : '';
        const confidence = result[0] && typeof result[0].confidence === 'number'
          ? result[0].confidence.toFixed(2)
          : 'н/д';

        if (!transcript) continue;

        if (!result.isFinal) {
          voiceAttemptHadSpeech = true;
          if (transcript !== lastInterimTranscript) {
            lastInterimTranscript = transcript;
            setVoiceState(`Слышу: ${transcript}`, 'active');
            logVoice(`Промежуточный текст: «${transcript}»`);
          }
          continue;
        }

        voiceAttemptHadSpeech = true;
        voiceRestartStreak = 0;
        voiceLastError = '';
        lastInterimTranscript = '';
        logVoice(`Финальный фрагмент: «${transcript}»; confidence=${confidence}`, 'success');
        appendVoiceTranscript(transcript);
      }
    };

    current.onerror = (event) => {
      const error = event.error || 'unknown';
      const detail = event.message ? `; detail=${event.message}` : '';
      voiceLastError = error;
      logVoice(`Событие onerror: ${error}${detail} (попытка ${attemptId})`, 'error');
      setVoiceState(`Ошибка: ${error}`, 'error');

      const fatal = ['not-allowed', 'service-not-allowed', 'audio-capture', 'language-not-supported'].includes(error);
      if (fatal) {
        voiceWanted = false;
        clearTimeout(voiceRestartTimer);
        updateVoiceButton();
        const help = error === 'not-allowed' || error === 'service-not-allowed'
          ? 'Разрешите микрофон для сайта в Chrome и проверьте системное разрешение.'
          : error === 'audio-capture'
            ? 'Микрофон недоступен или занят другим приложением.'
            : 'Браузер или сервис распознавания не поддерживает ru-RU.';
        notify(`Голосовой ввод: ${error}. ${help}`, true);
      } else if (error === 'network') {
        logVoice('Сервис распознавания не ответил: проверю сеть и повторю с увеличенной задержкой', 'warn');
        notify('Ошибка сети распознавания речи. Повтор будет выполнен автоматически.', true);
      } else if (error === 'no-speech') {
        logVoice('Браузер не обнаружил речь. Это не фатальная ошибка.', 'warn');
      } else if (error === 'aborted') {
        logVoice('Распознавание прервано браузером; ожидаю onend.', 'warn');
      }
    };

    current.onend = () => {
      if (recognition !== current) return;
      voiceActive = false;
      recognition = null;
      logVoice(`Событие onend: попытка ${attemptId} завершена; речь=${voiceAttemptHadSpeech}; последняя ошибка=${voiceLastError || 'нет'}`);

      if (voiceWanted && sessionId === voiceSessionId && app.streamActive && app.portOpen && !document.hidden) {
        if (voiceAttemptHadSpeech) voiceRestartStreak = 0;
        else voiceRestartStreak = Math.min(voiceRestartStreak + 1, 5);

        if (!voiceAttemptHadSpeech && voiceRestartStreak >= 4) {
          voiceWanted = false;
          clearTimeout(voiceRestartTimer);
          voiceRestartTimer = null;
          setVoiceState('Приостановлено: нет речи', 'warn');
          logVoice('Четыре сессии подряд без распознанной речи. Автоперезапуск остановлен, чтобы не держать микрофон.', 'warn');
          updateVoiceButton();
          return;
        }

        let wait;
        if (voiceLastError === 'network') {
          wait = Math.min(12000, 3000 * Math.pow(1.7, voiceRestartStreak));
        } else if (voiceLastError === 'no-speech' || !voiceAttemptHadSpeech) {
          wait = Math.min(8000, 1200 * Math.pow(1.7, Math.max(0, voiceRestartStreak - 1)));
        } else {
          wait = 700;
        }
        wait = Math.round(wait);

        setVoiceState(`Ожидание микрофона (${(wait / 1000).toFixed(1)} с)…`, 'warn');
        logVoice(`Перезапуск распознавания №${attemptId + 1} через ${wait} мс (серия без речи: ${voiceRestartStreak})`);
        clearTimeout(voiceRestartTimer);
        voiceRestartTimer = setTimeout(() => {
          voiceRestartTimer = null;
          startRecognitionSession(sessionId);
        }, wait);
      } else {
        setVoiceState('Не активно');
        updateVoiceButton();
      }
    };

    try {
      current.start();
    } catch (error) {
      if (recognition === current) recognition = null;
      voiceActive = false;
      voiceLastError = error.name || 'start-failed';
      logVoice(`Ошибка при вызове start() (попытка ${attemptId}): ${error.name || 'Error'}: ${error.message || error}`, 'error');

      if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
        voiceWanted = false;
        notify('Chrome запретил доступ к микрофону. Проверьте разрешения сайта.', true);
        updateVoiceButton();
      } else {
        voiceRestartStreak = Math.min(voiceRestartStreak + 1, 5);
        const wait = Math.min(10000, 1500 * Math.pow(1.7, voiceRestartStreak - 1));
        logVoice(`Повторный вызов start() через ${Math.round(wait)} мс`);
        clearTimeout(voiceRestartTimer);
        voiceRestartTimer = setTimeout(() => {
          voiceRestartTimer = null;
          if (voiceWanted && sessionId === voiceSessionId) startRecognitionSession(sessionId);
        }, wait);
      }
    }
  }

  function stopVoice(showMessage = true) {
    voiceWanted = false;
    clearTimeout(voiceRestartTimer);
    clearTimeout(voiceCommandBufferTimer);
    voiceRestartTimer = null;
    voiceCommandBufferTimer = null;
    voiceCommandBuffer = '';
    voiceCommandBufferUpdatedAt = 0;
    voiceSessionId++;

    const current = recognition;
    recognition = null;
    voiceActive = false;
    if (current) {
      try {
        current.stop();
      } catch (error) {
        logVoice(`Ошибка при остановке распознавания: ${error.message || error}`, 'warn');
      }
    }

    setVoiceState('Не активно');
    updateVoiceButton();
    logVoice('Голосовой режим выключен пользователем или приложением');
    if (showMessage) notify('Голосовой ввод выключен');
  }

  function normalizeVoiceText(value) {
    return String(value || '')
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/[.,!?;:()[\]{}]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function appendVoiceTranscript(transcript) {
    const fragment = normalizeVoiceText(transcript);
    if (!fragment) return;

    const now = Date.now();
    if (voiceCommandBuffer && now - voiceCommandBufferUpdatedAt > 7000) {
      logVoice(`Накопленная команда сброшена по таймауту: «${voiceCommandBuffer}»`, 'warn');
      voiceCommandBuffer = '';
    }

    voiceCommandBuffer = `${voiceCommandBuffer} ${fragment}`.trim();
    voiceCommandBufferUpdatedAt = now;
    logVoice(`Накопленная фраза: «${voiceCommandBuffer}»`);

    const handled = handleVoiceCommand(voiceCommandBuffer);
    if (handled) {
      clearTimeout(voiceCommandBufferTimer);
      voiceCommandBufferTimer = null;
      voiceCommandBuffer = '';
      voiceCommandBufferUpdatedAt = 0;
      return;
    }

    clearTimeout(voiceCommandBufferTimer);
    voiceCommandBufferTimer = setTimeout(() => {
      if (!voiceCommandBuffer) return;
      logVoice(`Команда не завершена за 7 секунд, накопленный текст очищен: «${voiceCommandBuffer}»`, 'warn');
      voiceCommandBuffer = '';
      voiceCommandBufferUpdatedAt = 0;
      voiceCommandBufferTimer = null;
    }, 7000);
  }

  const unitWords = new Map([
    ['ноль', 0], ['один', 1], ['одна', 1], ['одну', 1], ['одно', 1], ['два', 2], ['две', 2],
    ['три', 3], ['четыре', 4], ['пять', 5], ['шесть', 6], ['семь', 7], ['восемь', 8], ['девять', 9]
  ]);
  const teenWords = new Map([
    ['десять', 10], ['одиннадцать', 11], ['двенадцать', 12], ['тринадцать', 13], ['четырнадцать', 14],
    ['пятнадцать', 15], ['шестнадцать', 16], ['семнадцать', 17], ['восемнадцать', 18], ['девятнадцать', 19]
  ]);
  const tensWords = new Map([
    ['двадцать', 20], ['тридцать', 30], ['сорок', 40], ['пятьдесят', 50], ['шестьдесят', 60],
    ['семьдесят', 70], ['восемьдесят', 80], ['девяносто', 90]
  ]);
  const hundredWords = new Map([
    ['сто', 100], ['двести', 200], ['триста', 300], ['четыреста', 400], ['пятьсот', 500],
    ['шестьсот', 600], ['семьсот', 700], ['восемьсот', 800], ['девятьсот', 900]
  ]);
  const thousandWords = new Set(['тысяча', 'тысячу', 'тысячи', 'тысяч']);
  const gramWords = new Set(['г', 'гр', 'грамм', 'грамма', 'граммов', 'грамме', 'граммы']);

  function parseRussianWeight(raw) {
    const cleaned = raw.toLowerCase().replace(/[.,!?;:()]/g, ' ').replace(/ё/g, 'е').trim();
    const grouped = cleaned.match(/(?:^|\s)(\d{1,2})\s+(\d{3})(?=\s|$)/);
    if (grouped) return Number(grouped[1] + grouped[2]);

    const tokens = cleaned.split(/\s+/);
    let total = 0;
    let current = 0;
    let sawNumber = false;

    for (const token of tokens) {
      if (gramWords.has(token)) break;
      if (/^\d+$/.test(token)) {
        current += Number(token);
        sawNumber = true;
        continue;
      }
      if (thousandWords.has(token)) {
        total += (current || 1) * 1000;
        current = 0;
        sawNumber = true;
        continue;
      }
      if (hundredWords.has(token)) {
        current += hundredWords.get(token);
        sawNumber = true;
        continue;
      }
      if (teenWords.has(token)) {
        current += teenWords.get(token);
        sawNumber = true;
        continue;
      }
      if (tensWords.has(token)) {
        current += tensWords.get(token);
        sawNumber = true;
        continue;
      }
      if (unitWords.has(token)) {
        current += unitWords.get(token);
        sawNumber = true;
      }
    }

    return sawNumber ? total + current : NaN;
  }

  function isVoiceNumberToken(token) {
    return /^\d+$/.test(token) ||
      unitWords.has(token) ||
      teenWords.has(token) ||
      tensWords.has(token) ||
      hundredWords.has(token) ||
      thousandWords.has(token);
  }

  function isVoiceWeightPhrase(text) {
    const tokens = normalizeVoiceText(text).split(' ').filter(Boolean);
    return tokens.length > 0 &&
      tokens.every((token) => isVoiceNumberToken(token) || gramWords.has(token));
  }

  function splitVoiceProductAndWeight(text) {
    const tokens = normalizeVoiceText(text).split(' ').filter(Boolean);
    let end = tokens.length;
    while (end > 0 && gramWords.has(tokens[end - 1])) end--;

    let start = end;
    while (start > 0 && isVoiceNumberToken(tokens[start - 1])) start--;
    if (start === end) return null;

    return {
      productText: tokens.slice(0, start).join(' ').trim(),
      weightText: tokens.slice(start).join(' ').trim()
    };
  }

  function parseVoiceCustomProduct(text) {
    const split = splitVoiceProductAndWeight(text);
    if (!split || !split.productText || !isVoiceWeightPhrase(split.weightText)) return null;

    const clippedName = split.productText.slice(0, 42);
    return {
      type: 'custom',
      subtype: '',
      customProduct: capitalize(clippedName),
      customSubtype: '',
      remainder: split.weightText,
      matchedPhrase: split.productText,
      truncated: split.productText.length > clippedName.length
    };
  }

  function parseVoiceProductPrefix(text) {
    const input = normalizeVoiceText(text);
    const typeAliases = [
      { type: 'Перец фаршированный', aliases: ['перец фаршированный', 'фаршированный перец', 'перцы фаршированные'] },
      { type: 'Бульон', aliases: ['бульон', 'бульона'] },
      { type: 'Говядина', aliases: ['говядина', 'говядину', 'говяжий', 'говяжья'] },
      { type: 'Свинина', aliases: ['свинина', 'свинину', 'свиной', 'свиная'] },
      { type: 'Индейка', aliases: ['индейка', 'индейку', 'индейки'] },
      { type: 'Курица', aliases: ['курица', 'курицу', 'куриный', 'куриная'] },
      { type: 'Конина', aliases: ['конина', 'конину', 'конины'] },
      { type: 'Кости', aliases: ['кости', 'косточки', 'костей'] },
      { type: 'Клубника', aliases: ['клубника', 'клубнику', 'клубники'] },
      { type: 'Вишня', aliases: ['вишня', 'вишню', 'вишни'] },
      { type: 'Кабачок', aliases: ['кабачок', 'кабачки', 'кабачка'] }
    ].flatMap((item) => item.aliases.map((alias) => ({ type: item.type, alias })))
      .sort((a, b) => b.alias.length - a.alias.length);

    const match = typeAliases.find((item) => input === item.alias || input.startsWith(item.alias + ' '));
    if (!match) return null;

    let rest = input.slice(match.alias.length).trim();
    let subtype = '';

    if (MEAT_TYPES.has(match.type)) {
      const subtypeAliases = [
        { value: 'рубленная', aliases: ['рубленная', 'рубленая', 'рубленное', 'рубленый', 'рубленную'] },
        { value: 'кусковая', aliases: ['кусковая', 'кусковой', 'кусковое', 'кусками', 'кусочками'] },
        { value: 'фарш', aliases: ['фарш', 'фаршем', 'мясной фарш'] }
      ].flatMap((item) => item.aliases.map((alias) => ({ value: item.value, alias })))
        .sort((a, b) => b.alias.length - a.alias.length);

      const subtypeMatch = subtypeAliases.find((item) => rest === item.alias || rest.startsWith(item.alias + ' '));
      if (subtypeMatch) {
        subtype = subtypeMatch.value;
        rest = rest.slice(subtypeMatch.alias.length).trim();
      }
    } else if (match.type === 'Бульон') {
      const brothAliases = [
        { value: 'говядина', aliases: ['говядина', 'говяжий'] },
        { value: 'конина', aliases: ['конина', 'конский'] },
        { value: 'свинина', aliases: ['свинина', 'свиной'] }
      ].flatMap((item) => item.aliases.map((alias) => ({ value: item.value, alias })))
        .sort((a, b) => b.alias.length - a.alias.length);

      const brothMatch = brothAliases.find((item) => rest === item.alias || rest.startsWith(item.alias + ' '));
      if (brothMatch) {
        subtype = brothMatch.value;
        rest = rest.slice(brothMatch.alias.length).trim();
      }
    }

    return {
      type: match.type,
      subtype,
      remainder: rest,
      matchedPhrase: input.slice(0, input.length - rest.length).trim()
    };
  }

  function applyVoiceProduct(productRequest) {
    if (!productRequest) return false;

    if (productRequest.type === 'custom') {
      const customProduct = String(productRequest.customProduct || '').trim().slice(0, 42);
      if (!customProduct) return false;
      const customSubtype = String(productRequest.customSubtype || '').trim().slice(0, 42);
      $('productType').value = 'custom';
      $('customProduct').value = customProduct;
      $('customSubtype').value = customSubtype;
      updateSubtypes('');
    } else {
      const previousSubtype = getSubtype();
      $('productType').value = productRequest.type;
      const preferredSubtype = productRequest.subtype || previousSubtype;
      updateSubtypes(preferredSubtype);
    }

    updatePreview();
    saveSettings();
    const activeProduct = getProduct();
    logVoice(
      `Продукт изменён голосом: ${activeProduct.name}${activeProduct.subtype ? ' · ' + activeProduct.subtype : ''}`,
      'success'
    );
    return true;
  }

  function handleVoiceCommand(transcript) {
    const normalized = normalizeVoiceText(transcript);
    logVoice(`Разбор накопленной команды: «${normalized}»`);

    const words = normalized.split(' ').filter(Boolean);
    if (words.some((word) => ['стоп', 'останови', 'остановить'].includes(word)) &&
        (normalized.includes('поток') || words.includes('стоп'))) {
      logVoice('Обнаружена голосовая команда остановки потока', 'success');
      if (app.streamActive) {
        app.streamActive = false;
        stopVoice(false);
        updateStreamUi();
        updatePrintUi();
        updateVoiceButton();
        notify('Поток остановлен голосом');
      }
      return true;
    }

    const wakeIndex = words.indexOf('напечатай');
    if (wakeIndex < 0) {
      logVoice('Ожидаю ключевое слово «Напечатай»');
      return false;
    }

    const afterWake = words.slice(wakeIndex + 1).join(' ').trim();
    if (!afterWake) {
      logVoice('Ключевое слово услышано; ожидаю вес и, при необходимости, продукт', 'warn');
      return false;
    }

    let productRequest = null;
    let weightText = afterWake;

    if ($('voiceProductOverride').checked) {
      const prefixRequest = parseVoiceProductPrefix(afterWake);
      if (prefixRequest && (prefixRequest.remainder === '' || isVoiceWeightPhrase(prefixRequest.remainder))) {
        productRequest = prefixRequest;
        weightText = productRequest.remainder;
        logVoice(`Голосом распознан продукт: ${productRequest.type}${productRequest.subtype ? ' · ' + productRequest.subtype : ''}; остаток: «${weightText}»`);
      } else {
        productRequest = parseVoiceCustomProduct(afterWake);
        if (productRequest) {
          weightText = productRequest.remainder;
          logVoice(
            `Голосом распознан продукт вне справочника: «${productRequest.customProduct}»; остаток: «${weightText}»${productRequest.truncated ? ' (название сокращено до 42 символов)' : ''}`
          );
        }
      }
    }

    const grams = parseRussianWeight(weightText);
    logVoice(
      `Результат разбора веса: ${Number.isFinite(grams) ? grams + ' г' : 'не удалось распознать'}`,
      Number.isFinite(grams) ? 'success' : 'warn'
    );

    if (!isValidWeight(grams)) return false;
    if (!app.streamActive) {
      logVoice('Вес распознан, но поток на паузе — печать отменена', 'warn');
      notify('Поток на паузе — голосовая команда не напечатана', true);
      return true;
    }

    if (productRequest) applyVoiceProduct(productRequest);
    if (enqueuePrint(grams, 'voice')) {
      const activeProduct = getProduct();
      logVoice(
        `Этикетка «${activeProduct.name}${activeProduct.subtype ? ' · ' + activeProduct.subtype : ''}», ${grams} г добавлена в очередь`,
        'success'
      );
      speakVoiceFeedback(`Кома\u0301нда распо\u0301знана: ${grams} грамм`);
      return true;
    }

    logVoice('Не удалось добавить этикетку в очередь печати', 'error');
    return false;
  }

  async function copyVoiceLog() {
    const content = voiceLogItems
      .map((item) => `[${item.time}] [${item.level.toUpperCase()}] ${item.message}`)
      .join('\n');
    if (!content) {
      notify('Журнал пока пуст');
      return;
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(content);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = content;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        textarea.remove();
      }
      notify('Журнал скопирован');
    } catch (error) {
      logVoice(`Не удалось скопировать журнал: ${error.message || error}`, 'error');
      notify('Не удалось скопировать журнал', true);
    }
  }

  /* ------------------------------------------------------------------
     Events
     ------------------------------------------------------------------ */

  function installListeners() {
    // Steps and modes
    $$('.step').forEach((button) => {
      button.addEventListener('click', () => {
        const step = Number(button.dataset.stepTarget);
        goToStep(step, { focus: true });
      });
    });

    $('modeSingle').addEventListener('click', () => chooseMode('single'));
    $('modeStream').addEventListener('click', () => chooseMode('stream'));
    $('changeModeBtn').addEventListener('click', () => goToStep(2, { focus: true }));

    // Connection
    $('connectBtn').addEventListener('click', connectPrinter);
    $('otherPortBtn').addEventListener('click', requestPrinterPort);
    $('disconnectBtn').addEventListener('click', disconnectPrinter);
    $('resumeBtn').addEventListener('click', () => goToStep(2, { focus: true }));
    $('headerDeviceChip').addEventListener('click', () => {
      if (app.step === 1) {
        focusForStep(1);
      } else {
        goToStep(1, { focus: true });
      }
    });

    // Product
    $('productType').addEventListener('change', () => {
      updateSubtypes();
      saveSettings();
    });
    $('subtypeChips').addEventListener('change', () => {
      updatePreview();
      saveSettings();
    });
    $('customProduct').addEventListener('input', () => {
      updatePreview();
      saveSettings();
    });
    $('customSubtype').addEventListener('input', () => {
      updatePreview();
      saveSettings();
    });

    // Weight and printing
    $('weightInput').addEventListener('input', onWeightInput);
    $('weightInput').addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (!event.repeat) handlePrint();
    });
    $('printBtn').addEventListener('click', handlePrint);
    $('mobilePrintBtn').addEventListener('click', handlePrint);
    $('streamToggleBtn').addEventListener('click', toggleStream);
    $('clearHistoryBtn').addEventListener('click', clearHistory);
    $('mobileHistoryBtn').addEventListener('click', openHistoryDialog);
    $('historyCloseBtn').addEventListener('click', closeHistoryDialog);
    $('historyDoneBtn').addEventListener('click', closeHistoryDialog);
    $('clearHistoryDialogBtn').addEventListener('click', clearHistory);
    $('historyDialog').addEventListener('click', (event) => {
      if (event.target === $('historyDialog')) closeHistoryDialog();
    });

    // Voice
    $('voiceToggleBtn').addEventListener('click', () => {
      if (voiceWanted) stopVoice();
      else startVoice();
    });
    $('quickVoiceToggleBtn').addEventListener('click', () => {
      if (voiceWanted) stopVoice();
      else startVoice({ openCard: false });
    });
    $('voiceCloseBtn').addEventListener('click', () => {
      $('voiceCard').open = false;
    });
    $('voiceProductOverride').addEventListener('change', () => {
      saveSettings();
      logVoice(`Изменение продукта голосом: ${$('voiceProductOverride').checked ? 'разрешено' : 'запрещено'}`);
    });
    $('copyVoiceLogBtn').addEventListener('click', copyVoiceLog);
    $('clearVoiceLogBtn').addEventListener('click', () => {
      voiceLogItems.length = 0;
      $('voiceLog').textContent = '';
      $('voiceLogCount').textContent = '0 событий';
      logVoice('Журнал очищен');
    });

    // Settings dialog
    $('settingsBtn').addEventListener('click', openSettings);
    $('profileSettingsBtn').addEventListener('click', openSettings);
    $('settingsCloseBtn').addEventListener('click', closeSettings);
    $('settingsDoneBtn').addEventListener('click', closeSettings);
    $('settingsDialog').addEventListener('click', (event) => {
      if (event.target === $('settingsDialog')) closeSettings();
    });
    $('settingsDialog').addEventListener('close', () => {
      clearTimeout(settingsStatusTimer);
      $('settingsStatus').hidden = true;
      persistSettingsNow();
      updateProfileSummary();
    });

    $$('input[name="protocol"]').forEach((radio) => {
      radio.addEventListener('change', handleProtocolChange);
    });

    $('baudSelect').addEventListener('change', () => {
      saveSettings();
      showSettingsStatus(
        app.portOpen
          ? 'Скорость применится после переподключения принтера.'
          : 'Скорость сохранена.',
        app.portOpen ? 'warn' : 'success'
      );
    });

    $('dpiSelect').addEventListener('change', () => {
      syncPrintAreaUi();
      updateProtocolUi();
      saveSettings();
    });

    $('printWidthMm').addEventListener('input', () => {
      syncPrintAreaUi();
      saveSettings();
    });
    $('printHeightMm').addEventListener('input', () => {
      syncPrintAreaUi();
      saveSettings();
    });
    $('printWidthMm').addEventListener('change', commitPrintArea);
    $('printHeightMm').addEventListener('change', commitPrintArea);

    $('mediaSenseMode').addEventListener('change', () => {
      updateCalibrationState();
      saveSettings();
    });
    $('mediaGapMm').addEventListener('change', () => {
      const value = Number($('mediaGapMm').value);
      if (!Number.isFinite(value) || value < 0 || value > 25.4) {
        $('mediaGapMm').value = '2';
        showSettingsStatus('Зазор / метка должен быть от 0 до 25,4 мм.', 'error');
      }
      saveSettings();
    });
    $('horizontalOffsetMm').addEventListener('input', () => {
      updateProtocolUi();
      saveSettings();
    });
    $('horizontalOffsetMm').addEventListener('change', () => {
      const value = Number($('horizontalOffsetMm').value);
      if (!Number.isFinite(value) || value < -10 || value > 10) {
        $('horizontalOffsetMm').value = '-4.5';
        showSettingsStatus('Коррекция X должна быть от −10 до +10 мм.', 'error');
      }
      updateProtocolUi();
      saveSettings();
    });

    $('alignMediaBtn').addEventListener('click', alignMediaToLabelStart);
    $('autoReconnect').addEventListener('change', () => {
      saveSettings();
      showSettingsStatus(
        $('autoReconnect').checked
          ? 'При открытии сайт попробует подключить сохранённый принтер.'
          : 'Автоподключение выключено.',
        'success'
      );
    });

    // App lifecycle
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        logVoice('Вкладка перешла в фоновый режим. Android Chrome может остановить распознавание.', 'warn');
      } else {
        logVoice('Вкладка снова активна');
        if (voiceWanted && app.streamActive && app.portOpen && !voiceActive && !recognition) {
          clearTimeout(voiceRestartTimer);
          voiceRestartTimer = setTimeout(() => startRecognitionSession(voiceSessionId), 400);
        }
        refreshVoiceDiagnostics(false);
      }
    });
    window.addEventListener('online', () => logVoice('Сеть восстановлена'));
    window.addEventListener('offline', () => logVoice('Нет подключения к сети. Web Speech API может не работать.', 'warn'));
    window.addEventListener('pagehide', persistSettingsNow);

    window.addEventListener('resize', scheduleMobilePrintDock);
    document.addEventListener('focusin', scheduleMobilePrintDock);
    document.addEventListener('focusout', () => setTimeout(scheduleMobilePrintDock, 120));

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', scheduleMobilePrintDock);
      window.visualViewport.addEventListener('scroll', scheduleMobilePrintDock);
    }
  }

  /* ------------------------------------------------------------------
     Init
     ------------------------------------------------------------------ */

  function init() {
    const settings = readSettings();
    applySettings(settings);
    app.history = readHistory();

    installListeners();

    $('alignMediaBtn').disabled = true;
    syncPrintAreaUi();
    updateProtocolUi();
    renderHistory();
    renderModeBadges();
    renderModeUi();
    renderConnection();
    goToStep(1, { focus: false, scroll: false, announce: false, force: true });

    if (!speechApiAvailable()) {
      setVoiceState('Недоступно в браузере', 'error');
    } else {
      setVoiceState('Не активно');
    }
    updateVoiceButton();
    refreshVoiceDiagnostics(false);
    persistSettingsNow();
    updateMobilePrintDock();
    setupSerial();
  }

  init();
})();
