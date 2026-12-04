import test from 'node:test';
import assert from 'node:assert/strict';
import { redactPII, redactText } from '../services/piiRedaction.js';
import ReplenishmentAgentService from '../services/replenishmentAgentService.js';

test('redactPII', async (t) => {
  await t.test('drops personal keys at any depth, keeps operational fields', () => {
    const stats = { keys: 0, strings: 0 };
    const out = redactPII({
      sku: 'SKU-1001', stock: 4, leadTimeDays: 7,
      supplier: { name: 'Acme Parts', contactInfo: { email: 'a@acme.com', phone: '+91 98765 43210' } },
      history: [{ qty: 3, performedBy: 'u123' }]
    }, stats);
    assert.deepEqual(out, { sku: 'SKU-1001', stock: 4, leadTimeDays: 7, supplier: { name: 'Acme Parts' }, history: [{ qty: 3 }] });
    assert.equal(stats.keys, 2);
  });

  await t.test('masks emails and phone numbers inside free text', () => {
    assert.equal(redactText('Call Ravi at +91 98765-43210 or ravi@example.org'), 'Call Ravi at [redacted-phone] or [redacted-email]');
  });

  await t.test('does not mangle SKUs, dates or short numbers', () => {
    for (const s of ['SKU-1001', 'BATT-404', '2026-12-05', 'Order 45 units', 'TRK-2024-002']) {
      assert.equal(redactText(s), s);
    }
  });

  await t.test('numbers, booleans and null pass through', () => {
    assert.deepEqual(redactPII([1, true, null, 2.5]), [1, true, null, 2.5]);
  });
});

test('agent loop sends redacted tool output to the LLM', async () => {
  const sent = [];
  // Fake OpenAI-compatible client: first asks for a tool, then submits an empty plan
  const llmClient = {
    chat: {
      completions: {
        create: async ({ messages }) => {
          sent.push(JSON.parse(JSON.stringify(messages)));
          if (sent.length === 1) {
            return {
              choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'getSupplierInfo', arguments: '{"sku":"SKU-1"}' } }] } }],
              usage: { total_tokens: 10 }
            };
          }
          return { choices: [{ message: { role: 'assistant', content: '{"items":[]}' } }], usage: { total_tokens: 10 } };
        }
      }
    }
  };
  const toolExecutor = async () => ({ found: true, name: 'Acme', contactInfo: { email: 'buyer@acme.com' }, note: 'ping owner@acme.com' });

  await ReplenishmentAgentService.executeAgentLoop({
    userId: 'u1', maxProducts: 1, toolExecutor, llmClient, model: 'fake', tools: []
  }).catch(() => {}); // the plan outcome is irrelevant here; we inspect what was sent

  const toolMsg = sent.flat().find((m) => m.role === 'tool');
  assert.ok(toolMsg, 'tool output was sent to the LLM');
  assert.ok(!toolMsg.content.includes('@acme.com'), toolMsg.content);
  assert.match(toolMsg.content, /\[redacted-email\]/);
  assert.ok(!toolMsg.content.includes('contactInfo'));
});
