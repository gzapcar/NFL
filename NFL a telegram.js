// ==UserScript==
// @name         📺 MovistarPlus: NFL (25/26) -> eventos + capturas (800px) a Telegram (DAZN1/DAZN2)
// @namespace    https://example.local/
// @version      3.2.0
// @description  Busca NFL (T25/26)/(25/26) en DAZN 1 (m1sd) y DAZN 2 (m2sd) hoy + próximos días, y envía SOLO los eventos a Telegram + captura local (recortada a 800px de alto) de la URL del evento. No envía dazn.xml.
// @author       You
// @icon         https://www.movistarplus.es/favicon.ico
// @include      https://www.movistarplus.es/programacion-tv/m2sd*
// @include      https://www.movistarplus.es/programacion-tv/m1sd*
// @grant        GM_xmlhttpRequest
// @connect      www.movistarplus.es
// @connect      api.telegram.org
// @require      https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js
// ==/UserScript==

/*
  Fecha y hora (Europa/Madrid): 2026-01-03 00:00
  Versión: 3.2.0
  Icono: https://www.movistarplus.es/favicon.ico
*/

(function () {
  'use strict';

  // =========================
  // CONSTANTES (todas al principio y comentadas)
  // =========================

  // Canales a revisar
  const CHANNELS = [
    { id: 'm1sd', name: 'DAZN 1', baseUrl: 'https://www.movistarplus.es/programacion-tv/m1sd' },
    { id: 'm2sd', name: 'DAZN 2', baseUrl: 'https://www.movistarplus.es/programacion-tv/m2sd' },
  ];

  // Hoy + próximos días (máximo de enlaces por canal)
  const MAX_PAGES_TO_CHECK_PER_CHANNEL = 8;

  // Frecuencia de revisión
  const CHECK_EVERY_MS = 10 * 60 * 1000;

  // Telegram (RELLENA ESTO)
  const TELEGRAM_BOT_TOKEN = 'BOT_TOKEN';
  const TELEGRAM_CHAT_ID = 'ID';

  // NFL 25/26 (con o sin “T”)
  const NFL_NEEDLE_REGEX = /NFL\s*\((?:T)?25\/26\)/;
  const NFL_LINE_REGEX = /(NFL\s*\((?:T)?25\/26\):\s*.+?\s+\d{1,2}:\d{2})/;
  const NFL_PREFIX_REMOVE_REGEX = /^NFL\s*\((?:T)?25\/26\):\s*/;

  // Fecha desde URL tipo /YYYY-MM-DD
  const URL_DATE_REGEX = /\/(\d{4}-\d{2}-\d{2})(?:[/?#]|$)/;

  // Deduplicación SOLO en memoria (sin localStorage)
  const DEDUPE_IN_MEMORY = true;

  // Capturas
  const SCREENSHOT_WIDTH = 1200;         // ancho de render
  const SCREENSHOT_CROP_HEIGHT = 1800;    // ✅ solo 800px de alto
  const IFRAME_LOAD_TIMEOUT_MS = 25000;
  const POST_ACCEPT_WAIT_MS = 1200;
  const EXTRA_RENDER_WAIT_MS = 1200;

  // =========================
  // HELPERS
  // =========================

  function normalizeText(s) {
    return (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function absUrl(href, base) {
    try { return new URL(href, base).toString(); } catch { return null; }
  }

  function dateFromUrl(url) {
    const m = (url || '').match(URL_DATE_REGEX);
    return m ? m[1] : null;
  }

  function todayYMDLocal() {
    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  function canonicalDateOrToday(doc) {
    const canonical = doc.querySelector('link[rel="canonical"]');
    const href = canonical ? canonical.getAttribute('href') : null;
    return dateFromUrl(href) || todayYMDLocal();
  }

  // HH:MM al final
  function extractTimeHHMM(s) {
    const m = (s || '').match(/(\d{1,2}):(\d{2})\s*$/);
    if (!m) return null;
    const hh = String(parseInt(m[1], 10)).padStart(2, '0');
    return `${hh}:${m[2]}`;
  }

  function getEventIdFromUrl(url) {
    try { return new URL(url).searchParams.get('id') || null; } catch { return null; }
  }

  // Normaliza URL para dedupe (conserva id/tipo)
  function normalizeEventUrl(url) {
    try {
      const u = new URL(url);
      const id = u.searchParams.get('id');
      const tipo = u.searchParams.get('tipo');
      u.search = '';
      if (id) u.searchParams.set('id', id);
      if (tipo) u.searchParams.set('tipo', tipo);
      return u.toString();
    } catch {
      return url;
    }
  }

  function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  // =========================
  // TELEGRAM
  // =========================

  function tgAssertConfig() {
    if (!TELEGRAM_BOT_TOKEN || TELEGRAM_BOT_TOKEN.includes('PON_AQUI') ||
        !TELEGRAM_CHAT_ID || TELEGRAM_CHAT_ID.includes('PON_AQUI')) {
      throw new Error('Configura TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID dentro del script.');
    }
  }

  function buildMultipartBody(fields, fileFieldName, filename, fileBytes, mime) {
    const boundary = '----TMFormBoundary' + Math.random().toString(16).slice(2);
    const enc = new TextEncoder();
    const chunks = [];
    const pushStr = (s) => chunks.push(enc.encode(s));

    for (const [k, v] of Object.entries(fields)) {
      pushStr(`--${boundary}\r\n`);
      pushStr(`Content-Disposition: form-data; name="${k}"\r\n\r\n`);
      pushStr(`${v}\r\n`);
    }

    pushStr(`--${boundary}\r\n`);
    pushStr(`Content-Disposition: form-data; name="${fileFieldName}"; filename="${filename}"\r\n`);
    pushStr(`Content-Type: ${mime}\r\n\r\n`);
    chunks.push(fileBytes);
    pushStr(`\r\n--${boundary}--\r\n`);

    const total = chunks.reduce((sum, a) => sum + a.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const a of chunks) {
      out.set(a, offset);
      offset += a.length;
    }

    return { boundary, body: out.buffer };
  }

  function sendTelegramMessage(text) {
    tgAssertConfig();
    return new Promise((resolve, reject) => {
      const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
      const data = new URLSearchParams({
        chat_id: TELEGRAM_CHAT_ID,
        text,
        disable_web_page_preview: 'true',
      }).toString();

      GM_xmlhttpRequest({
        method: 'POST',
        url,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        data,
        timeout: 20000,
        onload: (r) => (r.status >= 200 && r.status < 300) ? resolve(r.responseText) : reject(new Error(`Telegram HTTP ${r.status}: ${r.responseText}`)),
        onerror: () => reject(new Error('Error de red Telegram')),
        ontimeout: () => reject(new Error('Timeout Telegram')),
      });
    });
  }

  function sendTelegramPhotoBytes(pngBytes, caption) {
    tgAssertConfig();
    return new Promise((resolve, reject) => {
      const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`;
      const fields = { chat_id: TELEGRAM_CHAT_ID };
      if (caption) fields.caption = caption;

      const { boundary, body } = buildMultipartBody(
        fields,
        'photo',
        'capture.png',
        pngBytes,
        'image/png'
      );

      GM_xmlhttpRequest({
        method: 'POST',
        url,
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        data: body,
        binary: true,
        timeout: 60000,
        onload: (r) => (r.status >= 200 && r.status < 300) ? resolve(r.responseText) : reject(new Error(`Telegram HTTP ${r.status}: ${r.responseText}`)),
        onerror: () => reject(new Error('Error de red Telegram (photo)')),
        ontimeout: () => reject(new Error('Timeout Telegram (photo)')),
      });
    });
  }

  // =========================
  // FETCH / PARSE
  // =========================

  function fetchHtml(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: 20000,
        onload: (r) => (r.status >= 200 && r.status < 300) ? resolve(r.responseText) : reject(new Error(`Fetch HTTP ${r.status}`)),
        onerror: () => reject(new Error('Error de red fetch')),
        ontimeout: () => reject(new Error('Timeout fetch')),
      });
    });
  }

  function parseDoc(html) {
    return new DOMParser().parseFromString(html, 'text/html');
  }

  function discoverDayLinksForChannel(doc, channelBaseUrl) {
    const anchors = Array.from(doc.querySelectorAll('a[href]'));
    const candidates = anchors
      .map(a => absUrl(a.getAttribute('href'), channelBaseUrl))
      .filter(href => href && href.startsWith(channelBaseUrl));

    const seen = new Set();
    const unique = [];
    for (const href of candidates) {
      if (seen.has(href)) continue;
      seen.add(href);
      unique.push(href);
    }

    if (!unique.includes(channelBaseUrl)) unique.unshift(channelBaseUrl);
    return unique.slice(0, MAX_PAGES_TO_CHECK_PER_CHANNEL);
  }

  // =========================
  // EXTRAER EVENTOS NFL + URL
  // =========================

  function findEventUrlFromNode(textNode, dayPageUrl) {
    const direct = textNode.parentElement ? textNode.parentElement.closest('a[href]') : null;
    if (direct) return absUrl(direct.getAttribute('href'), dayPageUrl);

    let el = textNode.parentElement;
    for (let i = 0; i < 10 && el; i++) {
      const a = el.querySelector && el.querySelector('a[href]');
      if (a) return absUrl(a.getAttribute('href'), dayPageUrl);
      el = el.parentElement;
    }
    return null;
  }

  function extractNflEvents(doc, dayPageUrl, ymd) {
    const out = [];
    const body = doc.body;
    if (!body) return out;

    const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let node;

    while ((node = walker.nextNode())) {
      const raw = node.textContent || '';
      if (!NFL_NEEDLE_REGEX.test(raw)) continue;

      let el = node.parentElement;
      let best = node.parentElement;

      while (el && el !== body) {
        const t = normalizeText(el.innerText);
        if (t.length >= 20) best = el;
        if (t.length > 400) break;
        el = el.parentElement;
      }

      const blockText = normalizeText(best ? best.innerText : raw);
      const m = blockText.match(NFL_LINE_REGEX);
      if (!m) continue;

      const nflLine = normalizeText(m[1]);                  // "NFL (T25/26): ... 02:00"
      const cleaned = nflLine.replace(NFL_PREFIX_REMOVE_REGEX, '').trim(); // "... 02:00"
      const hhmm = extractTimeHHMM(cleaned);
      if (!hhmm) continue;

      const eventUrl = findEventUrlFromNode(node, dayPageUrl) || '';
      const normUrl = eventUrl ? normalizeEventUrl(eventUrl) : '';
      const eventId = eventUrl ? (getEventIdFromUrl(eventUrl) || '') : '';

      const name = normalizeText(cleaned.replace(/\s+\d{1,2}:\d{2}\s*$/, ''));

      out.push({ date: ymd, hhmm, name, eventUrl, normUrl, eventId });
    }

    // dedupe dentro del doc
    const seen = new Set();
    return out.filter(e => {
      const k = e.eventId
        ? `${e.date}||${e.hhmm}||${e.eventId}`
        : `${e.date}||${e.hhmm}||${e.name}||${e.normUrl}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  // =========================
  // CAPTURA LOCAL (iframe + html2canvas) + CROP 800px
  // =========================

  function createHiddenIframe(url) {
    const iframe = document.createElement('iframe');
    iframe.src = url;
    iframe.style.position = 'fixed';
    iframe.style.left = '-10000px';
    iframe.style.top = '0';
    iframe.style.width = `${SCREENSHOT_WIDTH}px`;
    iframe.style.height = `${SCREENSHOT_CROP_HEIGHT}px`;
    iframe.style.opacity = '0';
    iframe.style.pointerEvents = 'none';
    iframe.setAttribute('aria-hidden', 'true');
    document.body.appendChild(iframe);
    return iframe;
  }

  function removeCookieOverlays(doc) {
    // Intento: click en botón "Aceptar"
    const buttons = Array.from(doc.querySelectorAll('button, a, input[type="button"], input[type="submit"]'));
    const accept = buttons.find(b => normalizeText(b.textContent).toLowerCase() === 'aceptar');
    if (accept) { try { accept.click(); } catch {} return true; }

    // Si no, eliminar overlays OneTrust/Optanon típicos
    const selectors = [
      '#onetrust-banner-sdk',
      '#onetrust-consent-sdk',
      '.onetrust-pc-dark-filter',
      '[id*="optanon"]',
      '[class*="optanon"]',
      '[id*="onetrust"]',
      '[class*="onetrust"]',
      '[role="dialog"]',
      '.modal',
      '.overlay',
    ];

    let removed = false;
    for (const sel of selectors) {
      for (const el of Array.from(doc.querySelectorAll(sel))) {
        const txt = normalizeText(el.textContent).toLowerCase();
        if (txt.includes('cookies') || sel.includes('onetrust') || sel.includes('optanon')) {
          try { el.remove(); removed = true; } catch {}
        }
      }
    }
    return removed;
  }

  function waitIframeLoad(iframe, timeoutMs) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Timeout cargando iframe (posible bloqueo X-Frame-Options/CSP).')), timeoutMs);
      iframe.onload = () => { clearTimeout(t); resolve(); };
      iframe.onerror = () => { clearTimeout(t); reject(new Error('Error cargando iframe.')); };
    });
  }

  function cropCanvasToHeight(srcCanvas, cropH) {
    const h = Math.min(cropH, srcCanvas.height);
    const dst = document.createElement('canvas');
    dst.width = srcCanvas.width;
    dst.height = h;
    const ctx = dst.getContext('2d');
    ctx.drawImage(srcCanvas, 0, 0, srcCanvas.width, h, 0, 0, srcCanvas.width, h);
    return dst;
  }

  function canvasToPngBytes(canvas) {
    const dataUrl = canvas.toDataURL('image/png');
    const base64 = dataUrl.split(',')[1];
    const binStr = atob(base64);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
    return bytes;
  }

  async function captureEventUrlToPngBytes(url) {
    const iframe = createHiddenIframe(url);
    try {
      await waitIframeLoad(iframe, IFRAME_LOAD_TIMEOUT_MS);
      const doc = iframe.contentDocument;
      if (!doc) throw new Error('No se puede acceder al contenido del iframe (bloqueo de seguridad).');

      const changed = removeCookieOverlays(doc);
      if (changed) await sleep(POST_ACCEPT_WAIT_MS);
      await sleep(EXTRA_RENDER_WAIT_MS);

      const target =
        doc.querySelector('main') ||
        doc.querySelector('[role="main"]') ||
        doc.body;

      const fullCanvas = await html2canvas(target, {
        backgroundColor: '#000000',
        useCORS: true,
        allowTaint: true,
        scale: 1,
        windowWidth: SCREENSHOT_WIDTH,
        logging: false,
      });

      // ✅ recorte a 800px de alto
      const cropped = cropCanvasToHeight(fullCanvas, SCREENSHOT_CROP_HEIGHT);
      return canvasToPngBytes(cropped);
    } finally {
      try { iframe.remove(); } catch {}
    }
  }

  // =========================
  // RECOLECTAR (sin duplicados)
  // =========================

  async function collectEvents() {
    const uniqueGlobal = new Set();
    const events = [];

    for (const ch of CHANNELS) {
      let baseHtml;
      try { baseHtml = await fetchHtml(ch.baseUrl); } catch { continue; }

      const baseDoc = parseDoc(baseHtml);
      const dayLinks = discoverDayLinksForChannel(baseDoc, ch.baseUrl);

      for (const dayUrl of dayLinks) {
        let html, doc;
        try {
          html = (dayUrl === ch.baseUrl) ? baseHtml : await fetchHtml(dayUrl);
          doc = parseDoc(html);
        } catch {
          continue;
        }

        const ymd = dateFromUrl(dayUrl) || canonicalDateOrToday(doc);
        const found = extractNflEvents(doc, dayUrl, ymd);

        for (const e of found) {
          const k = e.eventId
            ? `${e.date}||${e.hhmm}||${e.eventId}`
            : `${e.date}||${e.hhmm}||${e.name}||${e.normUrl}`;

          if (uniqueGlobal.has(k)) continue;
          uniqueGlobal.add(k);

          events.push({
            date: e.date,
            hhmm: e.hhmm,
            name: e.name,
            eventUrl: e.eventUrl,
            channel: ch.name, // primer canal donde aparece
          });
        }
      }
    }

    events.sort((a, b) => (`${a.date}T${a.hhmm}`).localeCompare(`${b.date}T${b.hhmm}`));
    return events;
  }

  // =========================
  // ENVIAR EVENTOS + CAPTURAS (sin XML)
  // =========================

  const sentThisSession = new Set();

  async function sendEventsToTelegram() {
    try {
      tgAssertConfig();

      const events = await collectEvents();
      if (events.length === 0) return;

      for (const e of events) {
        const dk = `${e.date}||${e.hhmm}||${e.name}||${normalizeEventUrl(e.eventUrl || '')}`;
        if (DEDUPE_IN_MEMORY && sentThisSession.has(dk)) continue;
        sentThisSession.add(dk);

        // ✅ enviar evento
        const urlPart = e.eventUrl ? ` ${e.eventUrl}` : '';
        const msg = `${e.date} [${e.channel}] ${e.name} ${e.hhmm}${urlPart}`;
        await sendTelegramMessage(msg);

        // ✅ enviar captura recortada
        if (e.eventUrl) {
          try {
            const pngBytes = await captureEventUrlToPngBytes(e.eventUrl);
            await sendTelegramPhotoBytes(pngBytes, `${e.date} [${e.channel}] ${e.name} ${e.hhmm}`);
          } catch (capErr) {
            await sendTelegramMessage(`⚠️ No pude capturar: ${e.eventUrl}\nMotivo: ${capErr?.message || capErr}`);
          }
        }
      }
    } catch (err) {
      console.error('[Eventos->TG] Error:', err);
      try { await sendTelegramMessage('❌ Error: ' + (err?.message || String(err))); } catch {}
    }
  }

  // =========================
  // EJECUCIÓN
  // =========================

  sendEventsToTelegram();
  if (CHECK_EVERY_MS > 0) setInterval(sendEventsToTelegram, CHECK_EVERY_MS);

})();
