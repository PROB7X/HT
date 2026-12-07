const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 3434;
const SECRET_PATH = path.join(__dirname, 'secret.json');
const HTML_PATH = path.join(__dirname, 'index.html');

// Память последних сообщений для связного диалога
let chatHistory = [];

function loadSecret() {
  try {
    const raw = fs.readFileSync(SECRET_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    console.error('Ошибка чтения secret.json:', err.message);
    return null;
  }
}

const server = http.createServer(async (req, res) => {
  // Отдача главной страницы
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    fs.readFile(HTML_PATH, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Ошибка загрузки index.html');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
    return;
  }

  // Эндпоинт общения с котиком
  if (req.method === 'POST' && req.url === '/api/chat') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { message, mood } = JSON.parse(body || '{}');
        const secret = loadSecret();

        if (!secret || !secret.apiKey || secret.apiKey.includes('ВСТАВЬТЕ')) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            reply: 'Мяу! Хозяин, ты забыл вписать мой секретный ключик в secret.json 🐾'
          }));
          return;
        }

        const systemContent = `${secret.systemPrompt}\nТекущее состояние котика: сытость ${mood.hunger}%, счастье ${mood.happiness}%, бодрость ${mood.energy}%. Учитывай это в ответе.`;

        chatHistory.push({ role: 'user', content: message });
        if (chatHistory.length > 10) {
          chatHistory = chatHistory.slice(-10);
        }

        const apiUrl = `${secret.baseUrl.replace(/\/$/, '')}/chat/completions`;
        const response = await fetch(apiUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${secret.apiKey}`
          },
          body: JSON.stringify({
            model: secret.model || 'qwen3.7-flash',
            messages: [
              { role: 'system', content: systemContent },
              ...chatHistory
            ],
            temperature: secret.temperature ?? 0.85,
            max_tokens: secret.maxTokens ?? 180
          })
        });

        const data = await response.json();

        if (!response.ok) {
          console.error('Ошибка API:', data);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            reply: 'Фр-р... Что-то голова закружилась, не могу сейчас ответить. Проверь ключ или баланс API 😿'
          }));
          return;
        }

        const reply = data.choices?.[0]?.message?.content?.trim() || 'Мур-мяу?';
        chatHistory.push({ role: 'assistant', content: reply });

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ reply }));
      } catch (err) {
        console.error('Ошибка сервера:', err);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ reply: 'Мяу... Ой, я споткнулся о проводок!' }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

server.listen(PORT, () => {
  console.log(`🐱 Котик-пет запущен: http://localhost:${PORT}`);
});
