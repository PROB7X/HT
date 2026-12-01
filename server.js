'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

// ---------- Настройки лимитов ----------
const DAY_LIMIT = 50;                       // запросов в день
const DAY_MS = 24 * 60 * 60 * 1000;         // 24 часа
const HISTORY_LIMIT = 20;                   // сколько последних сообщений отправлять модели
const MAX_INPUT_LEN = 8000;                 // максимальная длина одного сообщения

// ---------- Конфигурация из secret.json ----------
let config;
try {
  config = JSON.parse(fs.readFileSync(path.join(__dirname, 'secret.json'), 'utf8'));
} catch (err) {
  console.error('Не удалось прочитать secret.json:', err.message);
  process.exit(1);
}

const API_KEY = String(config.p1 || '') + String(config.p2 || '');
const BASE_URL = String(config.base_url || '').replace(/\/+$/, '');
const CHAT_MODEL = config.chat_model;
const SYSTEM_PROMPT = config.system_prompt || '';

if (!API_KEY || API_KEY === 'sk-' || !BASE_URL || !CHAT_MODEL) {
  console.error('Проверьте secret.json: заполните p2 (ключ), base_url и chat_model.');
  process.exit(1);
}

// ---------- Учёт лимитов (в памяти + файл rate.json) ----------
const RATE_FILE = path.join(__dirname, 'rate.json');
let usage = {};
try { usage = JSON.parse(fs.readFileSync(RATE_FILE, 'utf8')); } catch (_) { usage = {}; }

let saveScheduled = false;
function saveUsage() {
  if (saveScheduled) return;
  saveScheduled = true;
  setTimeout(() => {
    saveScheduled = false;
    try { fs.writeFileSync(RATE_FILE, JSON.stringify(usage, null, 2)); }
    catch (e) { console.error('Ошибка записи rate.json:', e.message); }
  }, 300);
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function getUsage(ip) {
  const now = Date.now();
  let u = usage[ip];
  if (!u || typeof u !== 'object') u = usage[ip] = { count: 0, firstAt: 0 };
  // Прошло 24 часа с первого запроса — сбрасываем лимит
  if (u.firstAt && now - u.firstAt >= DAY_MS) {
    u.count = 0;
    u.firstAt = 0;
    saveUsage();
  }
  return u;
}

function usagePayload(u) {
  return {
    remaining: Math.max(0, DAY_LIMIT - u.count),
    limit: DAY_LIMIT,
    resetAt: u.firstAt ? u.firstAt + DAY_MS : null
  };
}

function fmtLeft(ms) {
  const totalMin = Math.max(0, Math.ceil(ms / 60000));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return (h ? h + ' ч ' : '') + m + ' мин';
}

// ---------- Middleware ----------
app.use(express.json({ limit: '16mb' }));

// Запрещаем скачивание служебных файлов
app.use((req, res, next) => {
  if (/^(\/secret\.json|\/rate\.json|\/package(-lock)?\.json|\/\.gitignore|\/server\.js)$/.test(req.path)) {
    return res.status(403).end('Forbidden');
  }
  next();
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.use(express.static(__dirname, { index: false, dotfiles: 'deny' }));

// ---------- Текущий лимит для интерфейса ----------
app.get('/api/usage', (req, res) => {
  res.json({ usage: usagePayload(getUsage(getClientIp(req))) });
});

// ---------- Чат ----------
app.post('/api/chat', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const u = getUsage(ip);

    if (u.count >= DAY_LIMIT) {
      const left = u.firstAt + DAY_MS - Date.now();
      return res.status(429).json({
        error: 'limit',
        message: 'Лимит исчерпан. Доступ возобновится через ' + fmtLeft(left) + '.',
        ...usagePayload(u)
      });
    }

    const body = req.body || {};
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const image = (typeof body.image === 'string' &&
      /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\s]+$/.test(body.image))
      ? body.image : null;

    const history = messages
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') &&
        typeof m.content === 'string' && m.content.length <= MAX_INPUT_LEN)
      .slice(-HISTORY_LIMIT);

    if (!history.length || history[history.length - 1].role !== 'user') {
      return res.status(400).json({ error: 'empty', message: 'Пустой запрос.' });
    }

    // Собираем сообщения для API (OpenAI-совместимый формат)
    const apiMessages = [{ role: 'system', content: SYSTEM_PROMPT }];
    for (const m of history) apiMessages.push({ role: m.role, content: m.content });

    if (image) {
      const last = apiMessages[apiMessages.length - 1];
      last.content = [
        { type: 'text', text: last.content },
        { type: 'image_url', image_url: { url: image } }
      ];
    }

    // Запрос к нейросети
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120000);
    let response;
    try {
      response = await fetch(BASE_URL + '/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + API_KEY
        },
        body: JSON.stringify({
          model: CHAT_MODEL,
          messages: apiMessages,
          temperature: 0.4,
          max_tokens: 4096
        }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error('API ' + response.status + ': ' + errText.slice(0, 200));
    }

    const data = await response.json();
    const reply = data.choices && data.choices[0] && data.choices[0].message &&
      data.choices[0].message.content;
    if (!reply) throw new Error('Модель вернула пустой ответ');

    // Списание лимита — только после успешного ответа.
    // firstAt ставится ровно в момент самого первого запроса.
    if (!u.firstAt) u.firstAt = Date.now();
    u.count += 1;
    saveUsage();

    res.json({ reply, ...usagePayload(u) });
  } catch (err) {
    console.error('Ошибка /api/chat:', err.message);
    res.status(502).json({
      error: 'upstream',
      message: err.name === 'AbortError'
        ? 'Нейросеть отвечала слишком долго, попробуйте ещё раз.'
        : (err.message || 'Ошибка запроса к нейросети.')
    });
  }
});

app.listen(PORT, () => {
  console.log('Home Task запущен: http://localhost:' + PORT);
  console.log('Лимит: ' + DAY_LIMIT + ' запросов / 24 ч (на IP), модель: ' + CHAT_MODEL);
});
