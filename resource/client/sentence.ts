import {
  every,
  notify,
  onServerEvent,
  player,
  radial,
  resourceExport,
  triggerServerCallback,
} from "@aicore8/lib/client";
import { readVec4, waitFor } from "@aicore8/lib/shared";
import { Locale } from "common";
import { EVENTS } from "common/prison";
import { points } from "./points";

const core = resourceExport("ai-core");
/** Game timer of the release as the server last said (0 = free); the countdown runs on this client's clock. */
let releaseAt = 0;
/** The whole minutes last shown (notices at every 10 and in the last 5). */
let shown = 0;
export const jailed = () => releaseAt > 0;
/** Minutes left, rounded up; at least 1 until the server says the player is free. */
const minutesLeft = () =>
  jailed() ? Math.max(1, Math.ceil((releaseAt - GetGameTimer()) / 60_000)) : 0;

function show(): void {
  const left = minutesLeft();
  if (left === shown) return;
  shown = left;
  if (left > 0 && (left <= 5 || left % 10 === 0))
    notify(Locale("PRISON_TIME_LEFT", left), "info");
}

const clock = every(1000, show, { active: false, name: "sentence" });

function setLeft(seconds: number): void {
  const was = jailed();
  releaseAt = seconds > 0 ? GetGameTimer() + seconds * 1000 : 0;
  if (was !== jailed()) {
    points.refresh();
    radial.refresh();
  }
  clock.set(jailed());
  show();
}

onServerEvent(
  EVENTS.state,
  { args: ([s]) => (typeof s === "number" && s >= 0 ? [Math.floor(s)] : null) },
  setLeft,
);

// The snapshot once at start: after a restart of ai-prison the pushes went out before this script ran.
triggerServerCallback(EVENTS.stateRequest)
  .then((s) => {
    if (typeof s === "number" && s > 0 && !jailed()) setLeft(Math.floor(s));
  })
  .catch(() => undefined);

// The spawn may still be running when a sentence continues after a login: move once the character stands.
onServerEvent(
  EVENTS.move,
  {
    args: ([raw]) => {
      const to = readVec4(raw);
      return to ? [to] : null;
    },
  },
  async (to) => {
    await waitFor(() => core.IsPlayerLoaded() || undefined, 30_000).catch(
      () => undefined,
    );
    await player.teleport(to, { heading: to.heading });
  },
);

radial.add({
  id: "prison_time",
  label: Locale("PRISON_RADIAL"),
  icon: "clock",
  canShow: jailed,
  onPressed: () => notify(Locale("PRISON_TIME_LEFT", minutesLeft()), "info"),
});
