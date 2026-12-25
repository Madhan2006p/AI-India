import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, test } from 'node:test';
import { startApp } from './helpers.ts';

/** Stands in for the Claude API: asks for a tool, then answers with whatever `reply` makes of the tool's result. */
let reply: (toolResult: any) => string = () => '';
let useTools = true;
const requests: any[] = [];
const fake = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  requests.push(body);
  const last = body.messages.at(-1).content;
  const result = Array.isArray(last) ? last[0] : null;
  const orderId = String(body.messages[0].content).match(/[0-9a-f-]{36}/)![0];
  const callTool = useTools && !result;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({
    id: 'msg_1', type: 'message', role: 'assistant', model: body.model, usage: { input_tokens: 1, output_tokens: 1 }, stop_sequence: null,
    stop_reason: callTool ? 'tool_use' : 'end_turn',
    content: callTool
      ? [{ type: 'tool_use', id: 'tu_1', name: 'get_order_status', input: { order_id: orderId } }]
      : [{ type: 'text', text: reply(result && JSON.parse(result.content)) }],
  }));
});
await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
after(() => fake.close());

const t = await startApp('model', 6, {
  ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${(fake.address() as { port: number }).port}`,
});
const { restaurants: [kitchen], customers: [alice] } = await t.actors({ restaurants: 1, customers: 1 });
const { body: order } = await t.place(alice, kitchen);
await t.pay(order);
const ask = async () => (await t.call('POST', '/api/support/ask', { as: alice, body: { question: 'Where is my order?', order_id: order.id } })).body;

test('the model gets real data through its tool, and a faithful answer is used', async () => {
  reply = (facts) => `The kitchen is cooking your order (${facts.status}).`;
  const res = await ask();
  assert.equal(res.answer, 'The kitchen is cooking your order (ACCEPTED).');
  assert.equal(res.generated_by, 'claude');
  assert.deepEqual(res.tools_used, ['get_order_status']);
  assert.deepEqual(requests[0].tools.map((x: any) => x.name), ['get_order_status', 'get_delay_report']);
});

test('an answer with an invented status is replaced', async () => {
  reply = () => 'Good news, your order has been delivered!';
  const res = await ask();
  assert.equal(res.generated_by, 'template');
  assert.equal(res.status, 'ACCEPTED');
  assert.match(res.answer, /preparing/);
});

test('an answer given without looking anything up is replaced', async () => {
  useTools = false;
  reply = () => 'It is probably around the corner.';
  assert.equal((await ask()).generated_by, 'template');
});
