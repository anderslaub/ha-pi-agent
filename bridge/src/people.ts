/**
 * One conversation per person, across voice devices.
 *
 * A person known by voice (the speech-to-text's [Name] label) or by Home Assistant user has one conversation,
 * keyed by the person, not by the device. It follows them from device to device:
 *   - while it is active on another device (a request, or an answer still being spoken, within `activeMs`), a
 *     request from the same person on this device is ignored: this device overheard them;
 *   - once it has been quiet longer than that, this device takes it over and the conversation goes on here.
 * Unknown voices keep the device's own conversation. Independent of who spoke, the same words reaching a second
 * device within `echoMs` are ignored there (overheard: the second device did not recognise the voice).
 */
import { sameRequest } from "./speculation.ts";

export type Route =
  | { kind: "here"; key: string; moved?: string }
  | { kind: "elsewhere"; device: string; why: "person" | "same words" };

interface DeviceState {
  key: string;
  person?: string;
  /** last activity: a request, or the end of the answer being spoken (ms) */
  at: number;
  heard: string;
  heardAt: number;
}

/** "Anders Laub" and "anders" are the same person (voice names are often first names only) */
export function personId(name: string): string {
  return name.trim().split(/\s+/)[0]!.toLowerCase();
}

export const personKey = (name: string) => `person:${personId(name)}`;

export class PeopleRouter {
  private devices = new Map<string, DeviceState>();
  activeMs: number;
  echoMs: number;

  constructor(activeMs = 30_000, echoMs = 8_000) {
    this.activeMs = activeMs;
    this.echoMs = echoMs;
  }

  /**
   * Which conversation a request from a voice device goes to, or that another device has it.
   * `busy(key)`: that conversation is still answering (counts as active however long it takes).
   */
  route(o: {
    device: string;
    deviceKey: string;
    person?: string;
    heard: string;
    now: number;
    busy?: (key: string) => boolean;
  }): Route {
    const active = (d: DeviceState) => o.now - d.at < this.activeMs || !!o.busy?.(d.key);
    const heard = o.heard.trim();
    for (const [device, d] of this.devices) {
      if (device === o.device) continue;
      if (heard && o.now - d.heardAt < this.echoMs && sameRequest(d.heard, heard)) {
        return { kind: "elsewhere", device, why: "same words" };
      }
    }
    if (o.person) {
      const key = personKey(o.person);
      let moved: string | undefined;
      for (const [device, d] of this.devices) {
        if (device === o.device || d.key !== key) continue;
        if (active(d)) return { kind: "elsewhere", device, why: "person" };
        moved = device;
      }
      return { kind: "here", key, ...(moved ? { moved } : {}) };
    }
    // no name: a follow-up in this device's conversation (the label can be missing), else the device's own
    const cur = this.devices.get(o.device);
    if (cur && active(cur)) return { kind: "here", key: cur.key };
    return { kind: "here", key: o.deviceKey };
  }

  /** A request was taken on this device, into this conversation */
  taken(device: string, key: string, person: string | undefined, heard: string, now: number): void {
    // a person's conversation is on one device only: it left the others
    for (const [other, d] of this.devices) if (other !== device && d.key === key) this.devices.delete(other);
    const before = this.devices.get(device);
    this.devices.set(device, {
      key,
      person: person ?? (before?.key === key ? before.person : undefined),
      at: now,
      heard: heard.trim(),
      heardAt: now,
    });
  }

  /** The answer on this device ends at `until` (the end of its speech, estimated): active until then */
  answered(device: string, key: string, until: number): void {
    const d = this.devices.get(device);
    if (d && d.key === key) d.at = Math.max(d.at, until);
  }
}

/** Roughly how long speaking this text takes (ms): ~14 characters a second */
export function speechMs(text: string): number {
  return Math.round((text.trim().length / 14) * 1000);
}
