const express = require('express');
const axios = require('axios');

const app = express();

const PORT = process.env.PORT || 3000;
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY;
const NVIDIA_BASE_URL = process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1';

// Official NVIDIA API model ID (from build.nvidia.com code sample)
const DEFAULT_MODEL = 'z-ai/glm-5.3-flash';

// Accept common spellings of the model name and map them to the real ID
const MODEL_ALIASES = {
  'glm-5-3-flash': DEFAULT_MODEL,
  'glm-5.3-flash': DEFAULT_MODEL,
  'z-ai/glm-5-3-flash': DEFAULT_MODEL,
  'z-ai/glm-5.3-flash': DEFAULT_MODEL
};

if (!NVIDIA_API_KEY) {
  console.error('ERROR: NVIDIA_API_KEY environment variable is not set');
  process.exit(1);
}

// CORS (must come first)
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header(
    'Access-Control-Allow-Headers',
    req.headers['access-control-request-headers'] || 'Content-Type, Authorization, X-Requested-With'
  );
  res.header('Vary', 'Access-Control-Request-Headers');
  res.header('Access-Control-Max-Age', '3600');
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  next();
});

app.use(express.json({ limit: '10mb' }));

app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
  next();
});

// Health checks (plain text, tiny response for cron-job.org)
app.get('/', (req, res) => res.send('ok'));
app.get('/health', (req, res) => res.send('ok'));

// OpenAI-compatible chat completions
app.post('/v1/chat/completions', async (req, res) => {
  try {
    const {
      model, messages, temperature, max_tokens, stream,
      top_p, frequency_penalty, presence_penalty, stop
    } = req.body;

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({
        error: {
          message: 'messages field is required and must be a non-empty array',
          type: 'invalid_request_error',
          param: 'messages',
          code: 'invalid_messages'
        }
      });
    }

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (!msg.role || msg.content === undefined || msg.content === null) {
        return res.status(400).json({
          error: {
            message: `Message at index ${i} must have 'role' and 'content' fields`,
            type: 'invalid_request_error',
            param: `messages[${i}]`
          }
        });
      }
    }

    const resolvedModel = MODEL_ALIASES[model] || model || DEFAULT_MODEL;
    console.log(`Model requested: ${model || '(none)'} -> using: ${resolvedModel}`);

    const nvidiaRequest = {
      model: resolvedModel,
      messages,
      temperature: temperature !== undefined ? temperature : 0.7,
      max_tokens: max_tokens || 8192, // reasoning models spend tokens on thinking
      stream: !!stream
    };

    if (top_p !== undefined) nvidiaRequest.top_p = top_p;
    if (frequency_penalty !== undefined) nvidiaRequest.frequency_penalty = frequency_penalty;
    if (presence_penalty !== undefined) nvidiaRequest.presence_penalty = presence_penalty;
    if (stop !== undefined) nvidiaRequest.stop = stop;

    const response = await axios.post(
      `${NVIDIA_BASE_URL}/chat/completions`,
      nvidiaRequest,
      {
        headers: {
          'Authorization': `Bearer ${NVIDIA_API_KEY}`,
          'Content-Type': 'application/json',
          'Accept': stream ? 'text/event-stream' : 'application/json'
        },
        responseType: stream ? 'stream' : 'json',
        timeout: 180000,
        validateStatus: (status) => status < 500
      }
    );

    // Upstream 4xx: read the body (it's a stream when streaming) and forward as JSON
    if (response.status >= 400) {
      let body = response.data;
      if (stream) {
        let raw = '';
        for await (const chunk of response.data) raw += chunk.toString();
        try { body = JSON.parse(raw); }
        catch { body = { error: { message: raw, type: 'upstream_error' } }; }
      }
      console.error('NVIDIA returned error:', response.status, JSON.stringify(body));
      return res.status(response.status).json(body);
    }

    if (stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');

      response.data.pipe(res);

      response.data.on('error', (error) => {
        console.error('Stream error:', error);
        res.end();
      });

      // Stop upstream if the client disconnects
      req.on('close', () => response.data.destroy());
    } else {
      res.json(response.data);
    }
  } catch (error) {
    console.error('Error:', error.response?.data || error.message);

    if (error.code === 'ECONNABORTED') {
      return res.status(504).json({
        error: { message: 'Request timeout - the API took too long to respond', type: 'timeout_error', code: 'request_timeout' }
      });
    }

    if (error.code === 'ENOTFOUND' || error.code === 'ECONNREFUSED') {
      return res.status(503).json({
        error: { message: 'Unable to connect to NVIDIA API', type: 'connection_error', code: 'service_unavailable' }
      });
    }

    res.status(error.response?.status || 500).json({
      error: {
        message: error.response?.data?.error?.message || error.response?.data?.message || error.message,
        type: error.response?.data?.error?.type || 'proxy_error',
        code: error.response?.data?.error?.code || 'unknown_error'
      }
    });
  }
});

// Models list (always returns GLM so frontends see it)
app.get('/v1/models', (req, res) => {
  res.json({
    object: 'list',
    data: [
      {
        id: DEFAULT_MODEL,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: 'z-ai'
      }
    ]
  });
});

// 404
app.use((req, res) => {
  res.status(404).json({
    error: {
      message: `Route ${req.method} ${req.path} not found`,
      type: 'invalid_request_error',
      code: 'route_not_found'
    }
  });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({
    error: { message: 'Internal server error', type: 'server_error', code: 'internal_error' }
  });
});

const server = app.listen(PORT, () => {
  console.log(`Proxy server running on port ${PORT}`);
  console.log(`Base URL: ${NVIDIA_BASE_URL}`);
  console.log(`Default model: ${DEFAULT_MODEL}`);
});

const shutdown = (signal) => {
  console.log(`${signal} received, shutting down...`);
  server.close(() => process.exit(0));
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
