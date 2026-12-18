/**
 * This phone's pairing records, in IndexedDB. The device's private key is a non-extractable
 * CryptoKey: page scripts can use it but can't read its bytes, so it can't be copied off the phone.
 */
export interface PairingRecord {
  machineId: string;
  machineName: string;
  /** Laptop's public key, taken from the pairing QR code (never from the relay). */
  machinePub: string;
  deviceId: string;
  devicePriv: CryptoKey;
  devicePub: string;
  pairedAt: number;
}

const DB = "ra-cloud";
const STORE = "pairings";

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "machineId" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const r = fn(d.transaction(STORE, mode).objectStore(STORE));
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export const getPairing = (machineId: string) => tx<PairingRecord | undefined>("readonly", (s) => s.get(machineId));
export const putPairing = (r: PairingRecord) => tx("readwrite", (s) => s.put(r));
export const deletePairing = (machineId: string) => tx("readwrite", (s) => s.delete(machineId));
export const allPairings = () => tx<PairingRecord[]>("readonly", (s) => s.getAll());
