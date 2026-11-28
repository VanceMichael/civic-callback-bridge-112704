// 热线与在线人工入口共用的 HTTP 适配层。
// 同一套路由、同一个 CallbackService 实例；入口差异只体现在 origin/channel 字段，
// 因此顾客换入口不需要从头陈述，处理权与上下文由领域层统一裁决。

import { createServer } from 'node:http';
import { DomainError } from './service.mjs';

const STATUS_BY_CODE = {
  unknown_agent: 404,
  unknown_ticket: 404,
  unknown_shift: 404,
  unknown_queue: 404,
  unknown_call: 404,
  receipt_unknown: 404,
  bad_origin: 400,
  bad_channel: 400,
  outside_shift: 400,
  verification_failed: 422,
  no_capacity: 409,
  ticket_cancelled: 409,
  ticket_claimed: 409,
  call_not_answered: 409,
  skill_mismatch: 403,
  not_owner: 403,
  no_owner: 409,
  line_rejected: 502,
  line_unavailable: 502,
  terminate_failed: 502,
};

async function readBody(request) {
  let raw = '';
  for await (const chunk of request) raw += chunk;
  if (!raw) return {};
  return JSON.parse(raw);
}

function send(response, status, payload) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

export function createApp(service, { supervisorToken = 'supervisor' } = {}) {
  const requireSupervisor = (request) => {
    if (request.headers.authorization !== `Bearer ${supervisorToken}`) {
      throw new DomainError('not_owner', '需要主管权限');
    }
  };

  const routes = [
    {
      method: 'POST', path: /^\/intakes$/,
      handle: async (request) => {
        const body = await readBody(request);
        return { status: 201, body: service.intake(body) };
      },
    },
    {
      method: 'GET', path: /^\/tickets\/receipt\/([^/]+)$/,
      handle: async (request, _params) => {
        return { status: 200, body: service.findByReceipt(decodeURIComponent(_params[0])) };
      },
    },
    {
      method: 'GET', path: /^\/tickets\/([^/]+)$/,
      handle: async (request, params) => ({
        status: 200,
        body: service.publicView(service.getTicket(params[0])),
      }),
    },
    {
      method: 'POST', path: /^\/tickets\/([^/]+)\/verifications$/,
      handle: async (request, params) => {
        const body = await readBody(request);
        return {
          status: 200,
          body: service.verifyIdentity({ ticketId: params[0], ...body }),
        };
      },
    },
    {
      method: 'GET', path: /^\/queues\/([^/]+)\/slots$/,
      handle: async (request, params) => ({
        status: 200,
        body: { slots: service.availableSlots(params[0]) },
      }),
    },
    {
      method: 'POST', path: /^\/tickets\/([^/]+)\/callbacks$/,
      handle: async (request, params) => {
        const body = await readBody(request);
        return {
          status: 201,
          body: service.bookCallback({ ticketId: params[0], ...body }),
        };
      },
    },
    {
      method: 'POST', path: /^\/tickets\/([^/]+)\/cancellations$/,
      handle: async (request, params) => {
        const body = await readBody(request);
        return { status: 200, body: service.cancel({ ticketId: params[0], ...body }) };
      },
    },
    {
      method: 'POST', path: /^\/tickets\/([^/]+)\/reclassifications$/,
      handle: async (request, params) => {
        requireSupervisor(request);
        const body = await readBody(request);
        return { status: 200, body: service.reclassify({ ticketId: params[0], ...body }) };
      },
    },
    {
      method: 'POST', path: /^\/tickets\/([^/]+)\/claims$/,
      handle: async (request, params) => {
        const body = await readBody(request);
        const result = service.claim({ ticketId: params[0], ...body });
        return { status: result.won ? 201 : 200, body: result };
      },
    },
    {
      method: 'POST', path: /^\/tickets\/([^/]+)\/releases$/,
      handle: async (request, params) => {
        const body = await readBody(request);
        return { status: 200, body: service.release({ ticketId: params[0], ...body }) };
      },
    },
    {
      method: 'POST', path: /^\/tickets\/([^/]+)\/transfers$/,
      handle: async (request, params) => {
        const body = await readBody(request);
        return { status: 200, body: service.transfer({ ticketId: params[0], ...body }) };
      },
    },
    {
      method: 'POST', path: /^\/tickets\/([^/]+)\/revocations$/,
      handle: async (request, params) => {
        requireSupervisor(request);
        const body = await readBody(request);
        return { status: 200, body: service.supervisorRevoke({ ticketId: params[0], ...body }) };
      },
    },
    {
      method: 'POST', path: /^\/shifts\/([^/]+)\/notices$/,
      handle: async (request, params) => {
        requireSupervisor(request);
        const body = await readBody(request);
        return {
          status: 200,
          body: service.applyShiftNotice({
            notice: { ...body, shift: params[0] },
          }),
        };
      },
    },
    {
      method: 'POST', path: /^\/shifts\/([^/]+)\/expirations$/,
      handle: async (request, params) => {
        const body = await readBody(request).catch(() => ({}));
        return { status: 200, body: service.expireShift(params[0], body.at) };
      },
    },
    {
      method: 'GET', path: /^\/supervisor\/tickets\/([^/]+)$/,
      handle: async (request, params) => {
        requireSupervisor(request);
        return { status: 200, body: service.supervisorTicket(params[0]) };
      },
    },
    {
      method: 'GET', path: /^\/supervisor\/overview$/,
      handle: async (request) => {
        requireSupervisor(request);
        return { status: 200, body: service.supervisorOverview() };
      },
    },
  ];

  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
      const route = routes.find((candidate) =>
        candidate.method === request.method && candidate.path.test(pathname));
      if (!route) {
        send(response, 404, { code: 'no_route', message: '没有该入口' });
        return;
      }
      const params = pathname.match(route.path);
      const { status, body } = await route.handle(request, params.slice(1));
      send(response, status, body);
    } catch (error) {
      if (error instanceof SyntaxError) {
        send(response, 400, { code: 'bad_json', message: '请求体不是合法 JSON' });
        return;
      }
      if (error instanceof DomainError) {
        send(response, STATUS_BY_CODE[error.code] ?? 500, {
          code: error.code,
          message: error.message,
          ...(error.alternatives ? { alternatives: error.alternatives } : {}),
        });
        return;
      }
      send(response, 500, { code: 'internal_error', message: '服务内部错误' });
    }
  });

  return server;
}

export async function startApp(service, { port = 0, host = '127.0.0.1', ...options } = {}) {
  const server = createApp(service, options);
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, host, done);
  });
  return { server, url: `http://${host}:${server.address().port}` };
}
