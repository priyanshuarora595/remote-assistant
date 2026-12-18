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

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
