// Network layer and gateway client: the behaviour that must not run a task twice.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import transportModule from "./.build/transport.cjs";
import clientModule from "./.build/gatewayClient.cjs";

const { createFetchTransport, createNodeTransport, requestOnce } = transportModule;
const { HermesGatewayClient } = clientModule;

globalThis.window = globalThis;

/** Replace fetch and requestUrl, recording every real send. */
function stubNetwork(fetchImpl) {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    sent.push(`fetch ${opts.method} ${url}`);
    return fetchImpl(url, opts);
  };
  globalThis.__requestUrl = async (o) => {
    sent.push(`requestUrl ${o.method} ${o.url}`);
    return { status: 200, headers: {}, text: "ok" };
  };
  return { sent, restore: () => (globalThis.fetch = realFetch) };
}

const post = { method: "POST", headers: { Authorization: "Bearer k" }, body: "{}", timeoutMs: 5000 };

test("fetch transport: a failed POST is reported, never sent again", async () => {
  const net = stubNetwork(async (_url, opts) => {
    if (opts.method === "POST") throw new TypeError("connection dropped");
    return new Response("{}");
  });
  try {
    await assert.rejects(requestOnce(createFetchTransport(), "http://h/p/work/v1/runs", post), /connection dropped/);
    assert.deepEqual(net.sent, ["fetch GET http://h/p/work/v1/capabilities", "fetch POST http://h/p/work/v1/runs"]);
  } finally {
    net.restore();
  }
});

test("fetch transport: without CORS a POST goes through requestUrl exactly once", async () => {
  const net = stubNetwork(async () => {
    throw new TypeError("Failed to fetch");
  });
  try {
    const res = await requestOnce(createFetchTransport(), "http://h/v1/runs", post);
    assert.equal(res.body, "ok");
    assert.deepEqual(net.sent, ["fetch GET http://h/v1/capabilities", "requestUrl POST http://h/v1/runs"]);
  } finally {
    net.restore();
  }
});

test("node transport keeps multi-byte characters split across chunks", async () => {
  const bytes = Buffer.from("中文回复", "utf-8");
  const server = http.createServer((_req, res) => {
    res.write(bytes.subarray(0, 4));
    setTimeout(() => res.end(bytes.subarray(4)), 30);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/v1/x`;
    const res = await requestOnce(createNodeTransport(), url, { method: "GET", headers: {} });
    assert.equal(res.body, "中文回复");
  } finally {
    server.close();
  }
});

/** A gateway scripted per request, standing in for the transport. */
function scriptedTransport(name, reply) {
  const sent = [];
  return {
    sent,
    name,
    stream(url, opts, h) {
      sent.push(`${opts.method} ${url.replace("http://h", "")}`);
      queueMicrotask(() => reply(url, opts, h));
      return { destroy() {} };
    }
  };
}

const settings = { baseUrl: "http://h", apiKey: "k", transport: "runs", autoApproveTools: true, requestTimeoutMs: 5000 };

function respond(h, status, body) {
  h.onResponse(status, {});
  if (body) h.onData(body);
  h.onEnd();
}

function send(transport, extra = {}) {
  const client = new HermesGatewayClient(() => ({ ...settings, ...extra }), () => "", transport);
  return new Promise((resolve) => {
    client.sendMessage("hi", [], { onChunk() {}, onError: (m) => resolve({ error: m }), onDone: () => resolve({}) });
  });
}

function dropEventStream(url, _opts, h) {
  if (url.endsWith("/v1/runs")) respond(h, 202, '{"run_id":"r1"}');
  else if (url.endsWith("/events")) h.onError(new Error("network lost"));
  else respond(h, 200, 'data: {"choices":[{"delta":{"content":"again"}}]}\n\n');
}

test("mobile: a lost event stream does not send the prompt a second time", async () => {
  const transport = scriptedTransport("fetch", dropEventStream);
  const result = await send(transport);
  assert.match(result.error, /may still be running/);
  assert.deepEqual(transport.sent, ["POST /v1/runs", "GET /v1/runs/r1/events"]);
});

test("desktop: a lost event stream still falls back to chat completions", async () => {
  const transport = scriptedTransport("node", dropEventStream);
  await send(transport);
  assert.equal(transport.sent.at(-1), "POST /v1/chat/completions");
});

test("auto-approve answers with a choice the gateway offered", async () => {
  let answer;
  const transport = scriptedTransport("node", (url, opts, h) => {
    if (url.endsWith("/v1/runs")) return respond(h, 202, '{"run_id":"r1"}');
    if (url.endsWith("/approval")) {
      answer = JSON.parse(opts.body);
      return respond(h, 200, "{}");
    }
    const events = [
      { event: "approval.request", prompt_id: "p1", execution_generation: 2, choices: ["once", "deny"] },
      { event: "run.completed", output: "done" }
    ];
    respond(h, 200, events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
  });
  await send(transport);
  assert.deepEqual(answer, { request_id: "p1", execution_generation: 2, choice: "once" });
});

test("mobile: a gateway that cannot stream run events is used via chat completions", async () => {
  const transport = scriptedTransport("fetch", (_url, _opts, h) => respond(h, 200, ""));
  transport.canStreamRuns = async () => false;
  await send(transport);
  assert.deepEqual(transport.sent, ["POST /v1/chat/completions"]);
});

test("fetch transport: a run event stream is never requested a second time", async () => {
  const net = stubNetwork(async () => {
    throw new TypeError("Failed to fetch");
  });
  try {
    const opts = { method: "GET", headers: {}, timeoutMs: 5000 };
    await assert.rejects(requestOnce(createFetchTransport(), "http://h/v1/runs/r1/events", opts), /Failed to fetch/);
    assert.deepEqual(net.sent, ["fetch GET http://h/v1/runs/r1/events"]);
  } finally {
    net.restore();
  }
});

test("mobile: with auto-approve off, nothing is sent to a gateway that cannot ask", async () => {
  const transport = scriptedTransport("fetch", (_url, _opts, h) => respond(h, 200, ""));
  transport.canStreamRuns = async () => false;
  const result = await send(transport, { autoApproveTools: false });
  assert.match(result.error, /not sent/);
  assert.deepEqual(transport.sent, []);
});
