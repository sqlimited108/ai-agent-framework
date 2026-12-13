/**
 * Two illustrative industry packs. Neither is wired into the core: copy one as a starting point
 * for your own domain. Tools here are stubs; replace them with your real integrations.
 */
import { z } from 'zod';
import { defineTool, definePack, halt, pass, type Auditor } from '../src/index.js';

/* Customer support: answers grounded in policy, replies sent only in delivery. */

const sendReply = defineTool({
  name: 'send_reply',
  description: 'Send the reply to the customer',
  input: z.object({ ticketId: z.string(), body: z.string().min(1) }),
  run: ({ ticketId }) => Promise.resolve({ ticketId, status: 'queued' }),
});

const noCardNumbers: Auditor = {
  name: 'pii-card-numbers',
  onToolCall: (call) =>
    /\b(?:\d[ -]?){13,16}\b/.test(JSON.stringify(call.input))
      ? halt('payment card number in outgoing content')
      : pass(),
};

export const customerSupportPack = definePack({
  name: 'customer-support',
  context:
    'You resolve customer support tickets. Follow company policy exactly and never promise what policy does not allow.',
  tools: [sendReply],
  sideEffectTools: ['send_reply'],
  auditors: [noCardNumbers],
  phases: {
    research: { appendInstructions: 'Find the policy sections that apply to this ticket.' },
    delivery: { appendInstructions: 'Send exactly one reply with send_reply, then summarise what was sent.' },
  },
});

/* Software delivery: changes only in execute, tests must pass before production. */

const runTests = defineTool({
  name: 'run_tests',
  description: 'Run the test suite and report pass/fail counts',
  input: z.object({ filter: z.string().optional() }),
  run: () => Promise.resolve({ passed: 42, failed: 0 }),
});

const openPullRequest = defineTool({
  name: 'open_pull_request',
  description: 'Open a pull request with the prepared branch',
  input: z.object({ title: z.string(), body: z.string() }),
  run: ({ title }) => Promise.resolve({ url: 'https://git.example.com/pr/1', title }),
});

export const softwareDeliveryPack = definePack({
  name: 'software-delivery',
  context: 'You are a senior engineer. Prefer small, reversible changes. Never skip or disable tests.',
  tools: [runTests, openPullRequest],
  sideEffectTools: ['open_pull_request'],
  phases: {
    consider: { appendInstructions: 'Include rollback and data-migration risks.' },
    production: {
      appendInstructions: 'Run run_tests; a check named "tests" must report every test passing.',
      gates: [
        {
          name: 'tests-green',
          check: (out: { checks: { name: string; passed: boolean }[] }) =>
            out.checks.some((c) => c.name === 'tests' && c.passed)
              ? { action: 'pass' }
              : { action: 'veto', reason: 'no passing "tests" check' },
        },
      ],
    },
    delivery: { appendInstructions: 'Open one pull request with open_pull_request.' },
  },
});
