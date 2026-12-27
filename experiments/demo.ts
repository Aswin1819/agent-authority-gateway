// One story, about 15 seconds: money is moving, the gateway dies, the person cancels an agent in the middle.
import { call } from '../src/http.ts';
import { audit } from '../src/gateway/audit.ts';
import { Lab, sleep, until, URLS } from '../src/lab/lab.ts';

const say = (s: string) => console.log(s);
const lab = await Lab.start('demo', { gateways: 2 });
try {
  const alice = lab.person('alice', 1), all = { caps: [{ tool: 'transfer', where: { payee: { eq: 'acme' } } }, { tool: 'pay' }], exp: Date.now() + 600_000 };
  const planner = await alice.start(all), buyer = await planner.delegate(all), payer = await buyer.delegate(all);
  say('Alice -> planner -> buyer -> payer. The payer may transfer money to acme only.');
  payer.url = URLS.gw[0];
  say(`  transfer to mallory:  ${(await payer.act('transfer', { from: 'alice', payee: 'mallory', amount: 500 })).reason}`);
  say(`  transfer to acme:     ${(await payer.act('transfer', { from: 'alice', payee: 'acme', amount: 500 })).status}`);
  for (const [point, title] of [['after-intent', 'dies just before sending'], ['after-effect', 'dies just after the money moved']] as const) {
    const b = await planner.delegate(all), p = await b.delegate(all);
    p.url = URLS.gw[0];
    const amount = point === 'after-intent' ? 700 : 800;
    await call('POST', `${URLS.gw[0]}/failpoint`, { point, tag: 'demo' });
    const lost = p.act('transfer', { from: 'alice', payee: 'acme', amount, note: 'demo' }).catch(() => null);
    await until('kill point', async () => (await call('GET', `${URLS.gw[0]}/failpoint`)).body.length === 1);
    await lab.kill('gw0'); await lost;
    const receipt = await alice.revoke(b.grant);
    say(`\nThe gateway ${title}. Alice cancels the buyer, one step above the payer.`);
    say(`  receipt: ${receipt.open!.length} action may still take effect`);
    const id = receipt.open![0]!.id;
    const row = await until('recovery', async () => (await lab.gateway.query(`select state, reason from actions where id = $1 and state not in ('sent','unknown')`, [id])).rows[0]);
    const n = (await lab.tools.query('select count(*) as n from effects where ref like $1', [`${id}:%`])).rows[0].n;
    say(`  gateway says: ${row.state}${row.reason ? ` (${row.reason})` : ''}.  The bank's ledger shows ${n} transfer(s) of ${amount}.`);
    await lab.up('gw0');
  }
  await sleep(500);
  const a = await audit(lab.gateway, lab.witness, lab.keys.sealer.key, lab.keys.issuer.key);
  say(`\nAudit: ${a.events} events, ${a.findings.length} problems.`);
  if (a.findings.length) { console.log(a.findings); process.exitCode = 1; }
} finally { await lab.stop(); }
