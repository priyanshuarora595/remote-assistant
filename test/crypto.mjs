// Unit tests for the phone<->laptop encryption (src/shared/e2e.ts). Run after `npm run build`.
import * as e2e from "../dist/shared/e2e.js";

let failures = 0;
const check = (c, m) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (!c) failures++; };
const rejects = async (p) => { try { await p; return false; } catch { return true; } };

const machine = await e2e.generateStatic(true);
const M = { priv: machine.privateKey, pub: await e2e.exportPublic(machine.publicKey) };
const device = await e2e.generateStatic(false);
const D = { priv: device.privateKey, pub: await e2e.exportPublic(device.publicKey) };

async function handshake(dev = D, mach = M, devicePubKnownToMachine = D.pub, machinePubKnownToPhone = M.pub) {
  const sent = await e2e.phoneHello("dev1");
  const { reply, channel } = await e2e.machineRespond(mach, devicePubKnownToMachine, sent.hello);
  const phone = await e2e.phoneFinish(dev, machinePubKnownToPhone, sent, reply);
  return { phone, machine: channel };
}

const { phone, machine: mch } = await handshake();
const ct = await phone.seal({ t: "i", d: "ls\r" });
check((await mch.open(ct)).d === "ls\r", "phone -> laptop message decrypts");
check((await phone.open(await mch.seal({ t: "o", d: "hi" }))).d === "hi", "laptop -> phone message decrypts");
check(!ct.includes("ls"), "ciphertext doesn't contain the plaintext");

const c2 = await phone.seal({ n: 2 });
check(await rejects(mch.open(ct)), "replayed message is rejected");
const { phone: p2, machine: m2 } = await handshake();
const a = await p2.seal({ n: 1 }); const b = await p2.seal({ n: 2 });
check(await rejects(m2.open(b)), "reordered / dropped message is rejected");
const { phone: p3, machine: m3 } = await handshake();
const t = await p3.seal({ n: 1 });
const tampered = t.slice(0, -2) + (t.at(-2) === "A" ? "B" : "A") + t.at(-1);
check(await rejects(m3.open(tampered)), "tampered ciphertext is rejected");

const evilMachine = await e2e.generateStatic(true);
const EM = { priv: evilMachine.privateKey, pub: await e2e.exportPublic(evilMachine.publicKey) };
check(await rejects(handshake(D, EM, D.pub, M.pub)), "relay impersonating the laptop (wrong machine key) fails");
const evilDev = await e2e.generateStatic(false);
const ED = { priv: evilDev.privateKey, pub: await e2e.exportPublic(evilDev.publicKey) };
check(await rejects(handshake(ED, M, D.pub, M.pub)), "relay impersonating a paired phone (wrong device key) fails");

const s = e2e.randomB64u(32);
const mac = await e2e.pairMac(s, "p1", M.pub, D.pub, "OnePlus");
check(await e2e.pairMacOk(s, mac, "p1", M.pub, D.pub, "OnePlus"), "pairing MAC verifies with the QR secret");
check(!(await e2e.pairMacOk(s, mac, "p1", M.pub, ED.pub, "OnePlus")), "pairing MAC fails if the relay swaps the phone's key");
check(!(await e2e.pairMacOk(e2e.randomB64u(32), mac, "p1", M.pub, D.pub, "OnePlus")), "pairing MAC fails without the QR secret");
check(!(await e2e.pairMacOk(s, mac, "p1", M.pub + "", D.pub, "OnePlu", "s")), "field boundaries can't be shifted");

// ---------- pairing approved on the laptop's screen (comparison code) ----------
{
  const phoneKeys = await e2e.generateStatic(false);
  const P = { priv: phoneKeys.privateKey, pub: await e2e.exportPublic(phoneKeys.publicKey) };
  const { nP, commit } = await e2e.repairCommit(P.pub);
  const nM = e2e.randomB64u(16);
  check(await e2e.repairCommitOk(commit, P.pub, nP), "commitment verifies for the real phone key + nonce");
  check(!(await e2e.repairCommitOk(commit, P.pub, e2e.randomB64u(16))), "commitment can't be reopened with another nonce");
  check(!(await e2e.repairCommitOk(commit, D.pub, nP)), "commitment can't be reopened with another key");
  const codePhone = await e2e.repairCode(M.pub, P.pub, nM, nP);
  const codeLaptop = await e2e.repairCode(M.pub, P.pub, nM, nP);
  check(/^\d{6}$/.test(codePhone) && codePhone === codeLaptop, "both screens show the same 6-digit code");
  // A relay in the middle swaps in its own keys: the phone sees the relay's "laptop" key, the laptop sees the relay's "phone" key.
  const evilLaptop = await e2e.generateStatic(true), evilPhone = await e2e.generateStatic(false);
  const EL = await e2e.exportPublic(evilLaptop.publicKey), EP = await e2e.exportPublic(evilPhone.publicKey);
  const phoneSees = await e2e.repairCode(EL, P.pub, nM, nP);
  const laptopSees = await e2e.repairCode(M.pub, EP, nM, e2e.randomB64u(16));
  check(phoneSees !== laptopSees, "a key swap by the relay makes the two codes differ (person sees it and denies)");
  const kPhone = await e2e.repairKey(P.priv, M.pub, M.pub, P.pub, nM, nP);
  const kLaptop = await e2e.repairKey(M.priv, P.pub, M.pub, P.pub, nM, nP);
  check(kPhone === kLaptop, "after approval both sides derive the same pairing key");
  const kRelay = await e2e.repairKey(evilLaptop.privateKey, P.pub, M.pub, P.pub, nM, nP);
  check(kRelay !== kLaptop, "the relay can't derive that key");
  const mac = await e2e.pairMac(kLaptop, "r-approved", nM, "{options}");
  check(await e2e.pairMacOk(kPhone, mac, "r-approved", nM, "{options}") && !(await e2e.pairMacOk(kPhone, mac, "r-approved", nM, "{swapped}")), "messages after approval are authenticated (a swapped passkey request is caught)");
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
