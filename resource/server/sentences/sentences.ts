import {
  aiLog,
  coordsOf,
  Cooldowns,
  dispatch,
  inventory,
  mdt,
  notify,
  online,
  PlayerMap,
} from "@aicore8/lib/server";
import { pickRandom, zoneContains } from "@aicore8/lib/shared";
import { Locale } from "common";
import { EVENTS, META } from "common/prison";
import { core, log, settings } from "../content";
import { toItems } from "./storedItems";

/** Minutes between two refreshes of `injail` while the sentence runs (what a crash can lose). */
const REFRESH_MINUTES = 5;

interface Sentence {
  /** Epoch ms of the release. */
  releaseAt: number;
  /** The minutes last written to `injail`. */
  written: number;
}

/**
 * Sentences of the loaded characters, counted by the server only: the release time in memory, the minutes left in
 * ai-core's metadata (QB's `injail`, so QB scripts see it) written at every change, every 5 minutes and at unload,
 * confiscated items in `jailitems`. The client gets the time left once per change and counts down on its own clock;
 * one pass every 10 s releases whoever is done and checks the area.
 */
/** Whole minutes left of a running sentence, rounded up (at least 1). */
const minutesLeft = (sentence: Sentence): number =>
  Math.max(1, Math.ceil((sentence.releaseAt - Date.now()) / 60_000));

class Sentences {
  /** A drop that reaches this map before ai-core's unload still writes the time left. */
  private readonly jailed = new PlayerMap<Sentence>({
    onDrop: (source, sentence) => this.persist(source, sentence),
  });
  /** The last escape caught per player (the colshape exit and the timer can see the same one). */
  private readonly caught = new Cooldowns();
  /** True while this resource writes `injail` (its own `metaChanged` is not a third-party jail). */
  private writing = false;

  /** Whole minutes left, rounded up (at least 1 while jailed); 0 when free. */
  minutesOf(source: number): number {
    const sentence = this.jailed.get(source);
    return sentence ? minutesLeft(sentence) : 0;
  }

  /** Seconds left (0 = free): the client's snapshot when its script starts. */
  secondsOf(source: number): number {
    const sentence = this.jailed.get(source);
    return sentence
      ? Math.ceil(Math.max(0, sentence.releaseAt - Date.now()) / 1000)
      : 0;
  }

  /** Writes `injail` (its own `metaChanged` is not a third-party jail). */
  private writeMinutes(source: number, minutes: number): void {
    this.writing = true;
    try {
      core.SetMeta(source, META.minutes, minutes);
    } finally {
      this.writing = false;
    }
  }

  /** Sets the time left (0 = free) and tells the client once: it counts down on its own clock. */
  private store(source: number, ms: number): void {
    const minutes = ms > 0 ? Math.max(1, Math.ceil(ms / 60_000)) : 0;
    this.writeMinutes(source, minutes);
    if (minutes > 0)
      this.jailed.set(source, { releaseAt: Date.now() + ms, written: minutes });
    else this.jailed.delete(source);
    emitNet(EVENTS.state, source, Math.ceil(Math.max(0, ms) / 1000));
  }

  private toCell(source: number): void {
    const spawns = settings.value.spawns;
    emitNet(EVENTS.move, source, pickRandom(spawns));
  }

  /** Puts (or keeps) the player in prison for `minutes` (capped by the panel). */
  jail(source: number, minutes: number, by = 0): boolean {
    if (!online.character(source)) return false;
    const total = Math.min(
      Math.max(1, Math.floor(minutes)),
      settings.value.maxMinutes,
    );
    const first = !this.jailed.has(source);
    if (
      first &&
      settings.value.confiscate &&
      !toItems(core.GetMeta(source, META.items)).length
    ) {
      const items = inventory
        .getItems(source)
        .map(({ name, count, metadata }) => ({ name, count, metadata }));
      core.SetMeta(source, META.items, items);
      inventory.clearInventory(source);
    }
    this.store(source, total * 60_000);
    if (first) this.toCell(source);
    notify(source, Locale("PRISON_JAILED", total), "warning", 8000);
    aiLog("prison", `jailed for ${total} min`, {
      source: by || undefined,
      target: source,
      metadata: { minutes: total },
    });
    mdt.record({
      kind: "jail",
      target: source,
      by: by || undefined,
      title: Locale("PRISON_RECORD_JAIL", total),
      minutes: total,
    });
    return true;
  }

  /** Lets the player out at the release point with the confiscated items. */
  release(source: number, why: "served" | "released"): void {
    if (!this.jailed.has(source)) return;
    this.store(source, 0);
    for (const item of toItems(core.GetMeta(source, META.items)))
      if (!inventory.addItem(source, item.name, item.count, item.metadata))
        log.warn(`could not give back ${item.count} ${item.name} to ${source}`);
    core.SetMeta(source, META.items, null);
    emitNet(EVENTS.move, source, settings.value.release);
    notify(
      source,
      Locale(why === "served" ? "PRISON_SERVED" : "PRISON_RELEASED"),
      "success",
      8000,
    );
    aiLog("prison", why, { target: source });
  }

  /** Changes the sentence by `delta` minutes (work: minus, escape: plus); reaching 0 lets the player out. */
  add(source: number, delta: number): number {
    const sentence = this.jailed.get(source);
    if (!sentence) return 0;
    const left = sentence.releaseAt - Date.now() + delta * 60_000;
    if (left <= 0) {
      this.release(source, "served");
      return 0;
    }
    this.store(source, left);
    return this.minutesOf(source);
  }

  /** A character comes in: a running sentence continues (time served offline counted when the panel says so). */
  load(source: number): void {
    let minutes = Number(core.GetMeta(source, META.minutes)) || 0;
    const leftAt = Number(core.GetMeta(source, META.leftAt)) || 0;
    if (leftAt) core.SetMeta(source, META.leftAt, null);
    if (minutes <= 0) return;
    if (settings.value.countOffline && leftAt)
      minutes -= Math.floor((Date.now() - leftAt) / 60_000);
    this.jailed.set(source, {
      releaseAt: Date.now() + Math.max(1, minutes) * 60_000,
      written: 0,
    });
    if (minutes <= 0) return this.release(source, "served");
    this.store(source, minutes * 60_000);
    this.toCell(source);
  }

  /** The character leaves: `injail` gets the minutes left (the next load continues from there). */
  unload(source: number): void {
    const sentence = this.jailed.get(source);
    if (!sentence) return;
    this.jailed.delete(source);
    this.persist(source, sentence);
  }

  /** `injail` gets the minutes left (and the leave time when offline time counts). */
  private persist(source: number, sentence: Sentence): void {
    this.writeMinutes(source, minutesLeft(sentence));
    if (settings.value.countOffline)
      core.SetMeta(source, META.leftAt, Date.now());
  }

  /** The resource stops: `injail` of every jailed player gets the minutes left. */
  saveAll(): void {
    for (const source of this.jailed.keys())
      this.writeMinutes(source, this.minutesOf(source));
  }

  /** Another script set `injail` (a QB police job): the sentence starts here. */
  external(source: number, value: unknown): void {
    if (this.writing) return;
    const minutes = Number(value) || 0;
    // A script writing back the value it read (up to 5 minutes old, see `pass`) is no new sentence.
    if (
      minutes > 0 &&
      minutes !== this.minutesOf(source) &&
      minutes !== this.jailed.get(source)?.written
    )
      this.jail(source, minutes);
    else if (minutes <= 0 && this.jailed.has(source))
      this.release(source, "released");
  }

  /** The 10 s pass: releases whoever served their time, refreshes `injail` every 5 minutes, checks the area. */
  pass(): void {
    const now = Date.now();
    for (const [source, sentence] of this.jailed) {
      if (sentence.releaseAt <= now) {
        this.release(source, "served");
        continue;
      }
      const left = this.minutesOf(source);
      if (sentence.written - left >= REFRESH_MINUTES) {
        sentence.written = left;
        this.writeMinutes(source, left);
      }
      this.checkEscape(source);
    }
  }

  /**
   * Outside the prison area: back to a cell with the penalty, and the police hear of it. Called by the timer and at
   * once by the area's colshape exit; one catch per 5 s, so both never punish the same escape (shorter
   * than the timer: a repeated escape is still caught at every check).
   */
  checkEscape(source: number): void {
    const zone = settings.value.zone;
    if (!zone || !this.jailed.has(source)) return;
    const at = coordsOf(source);
    if (!at || zoneContains(zone, at.x, at.y, at.z)) return;
    if (!this.caught.take(source, 5_000)) return;
    const penalty = settings.value.escapePenalty;
    if (penalty > 0) this.add(source, penalty);
    this.toCell(source);
    notify(source, Locale("PRISON_ESCAPE_CAUGHT", penalty), "error", 8000);
    if (settings.value.escapeAlert)
      dispatch.alert({
        code: "10-98",
        title: Locale("ALERT_ESCAPE_TITLE"),
        message: Locale("ALERT_ESCAPE_MESSAGE"),
        coords: at,
        source,
        icon: "person-running",
        priority: "high",
      });
    aiLog("prison", "escape attempt", {
      target: source,
      metadata: { penalty },
    });
  }
}

export const sentences = new Sentences();
