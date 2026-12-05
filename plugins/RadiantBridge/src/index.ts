import { LunaUnload, Tracer } from "@luna/core";
import { MediaItem, PlayState, redux } from "@luna/lib";
import { writeBridgeFile } from "./write.native";

export const { trace } = Tracer("[RadiantBridge]");
export const unloads = new Set<LunaUnload>();

// Radiant Lyrics' lyrics endpoints (primary, then its fallback) and its Sylla AI jobs.
const LYRICS_ENDPOINTS = ["https://api.radiant-lyrics.org/rl-api", "https://rl-api.kineticsand.net/lyrics"];
const SYLLA = /^https:\/\/api\.radiant-lyrics\.org\/sylla-(align|gen)\b/;

const publish = (name: string, data: unknown) =>
	writeBridgeFile(name, JSON.stringify(data)).catch((err) => console.error("[RadiantBridge] write failed:", name, err));

const urlOf = (input: RequestInfo | URL): string =>
	typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

const queryOf = (url: string) => Object.fromEntries(new URL(url).searchParams);

const inspect = (url: string, init: RequestInit | undefined, res: Response) => {
	if (LYRICS_ENDPOINTS.some((endpoint) => url.startsWith(endpoint)) && !url.includes("flush=true")) {
		const query = queryOf(url);
		// 404 means "no lyrics for this track"; other failures make Radiant try again elsewhere.
		if (res.status === 404) {
			publish("lyrics", { source: "rl-api", query, lyrics: null, at: Date.now() });
			return;
		}
		if (!res.ok) return;
		res.clone()
			.json()
			.then((lyrics) => publish("lyrics", { source: "rl-api", query, lyrics, at: Date.now() }))
			.catch(() => {});
		return;
	}

	const sylla = SYLLA.exec(url);
	if (sylla && res.ok) {
		let request: Record<string, unknown> = {};
		try {
			request = JSON.parse(typeof init?.body === "string" ? init.body : "{}");
		} catch {}
		const query = { tidal_id: request.tidal_id, title: request.title, artist: request.artist, isrc: request.isrc };
		res.clone()
			.text()
			.then((text) => {
				// NDJSON stream: progress events, then {"event":"done","status":200,"body":{...}}.
				const events = text
					.split("\n")
					.filter((line) => line.trim() !== "")
					.map((line) => {
						try {
							return JSON.parse(line);
						} catch {
							return null;
						}
					});
				const done = events.find((e) => e?.event === "done" && e.status === 200);
				const lyrics = done?.body?.lyrics;
				if (lyrics?.type !== "Word" || !Array.isArray(lyrics.data)) return;
				publish("lyrics", {
					source: "sylla",
					query,
					lyrics: {
						...lyrics,
						_synthesized: true,
						_synthesisType: sylla[1] === "align" ? "Align" : "Generate",
						_confidence: done.body.confidence,
					},
					at: Date.now(),
				});
			})
			.catch(() => {});
	}
};

const originalFetch = window.fetch;
const bridgedFetch: typeof fetch = async (input, init) => {
	const res = await originalFetch.call(window, input, init);
	try {
		inspect(urlOf(input), init, res);
	} catch (err) {
		console.error("[RadiantBridge] inspect failed:", err);
	}
	return res;
};
window.fetch = bridgedFetch;
unloads.add(() => {
	if (window.fetch === bridgedFetch) window.fetch = originalFetch;
});

// ── Playback state ─────────────────────────────────────────────────────────
// Written whenever Tidal's own position, the play state or the track changes,
// with the wall-clock time of that change; readers extrapolate from there the
// way Radiant Lyrics does.

const currentTime = (): number =>
	(PlayState as unknown as { currentTime?: number }).currentTime ?? PlayState.playTime ?? 0;

let lastTime = NaN;
let lastPlaying = false;
let lastTrackId = "";
let track: { trackId: string; title: string; artist: string; isrc: string } | null = null;

const describe = (item: MediaItem) => {
	const tidal = item.tidalItem;
	const version = (tidal as { version?: string }).version;
	return {
		trackId: String(tidal.id),
		title: version ? `${tidal.title} (${version})` : (tidal.title ?? ""),
		artist: tidal.artist?.name ?? tidal.artists?.[0]?.name ?? "",
		isrc: tidal.isrc ?? "",
	};
};

const loadTrack = async (trackId: string) => {
	const item = await MediaItem.fromPlaybackContext().catch(() => undefined);
	if (!item?.tidalItem || String(item.tidalItem.id) !== trackId) return;
	track = describe(item);
	writeState(true);
};

// ── Crossfade ──────────────────────────────────────────────────────────────
// Radiant Lyrics (cover-swap/art-wave.ts) starts its cover transition when
// TIDAL's crossfade starts and lets it run as long as the crossfade. Same
// detection: a new player starts while another is within the crossfade of its
// end. Only the web player crossfades, and only when playing locally.

const PLAYER_MEDIA = "#tidal-player-root video, #tidal-player-root audio";

const crossfadeMs = (): number => {
	if ("NativePlayerComponent" in window) return 0;
	try {
		const state = redux.store.getState() as any;
		if (state.activePlayer?.activePlayer !== "PLAYER_SDK") return 0;
		const ms = Math.max(0, Number(state.settings?.crossfadeInMs) || 0);
		return state.settings?.crossfadeEnabled && ms > 0 ? ms : 0;
	} catch {
		return 0;
	}
};

const secondsLeft = (except: EventTarget | null, withinS: number): number | null => {
	for (const el of document.querySelectorAll<HTMLMediaElement>(PLAYER_MEDIA)) {
		if (el === except || el.paused || !Number.isFinite(el.duration)) continue;
		const left = (el.duration - el.currentTime) / (el.playbackRate || 1);
		if (left > 0 && left <= withinS) return left;
	}
	return null;
};

let crossfade: { coverUrl: string; at: number; spanMs: number; trackId: string; title: string; artist: string } | null =
	null;

const onPlay = (e: Event) => {
	const el = e.target;
	if (!(el instanceof HTMLMediaElement) || el.currentTime > 1 || !el.closest("#tidal-player-root")) return;
	const ms = crossfadeMs();
	if (!ms) return;
	const left = secondsLeft(el, ms / 1000 + 1);
	if (left === null) return;
	const at = Date.now();
	const spanMs = Math.max(300, Math.min(ms, left * 1000));
	PlayState.nextMediaItem()
		.then(async (next) => {
			if (!next?.tidalItem) return;
			const coverUrl = await next.coverUrl({ res: "1280" });
			if (!coverUrl || Date.now() >= at + spanMs) return;
			const { trackId, title, artist } = describe(next);
			crossfade = { coverUrl, at, spanMs, trackId, title, artist };
			writeState(true);
		})
		.catch(() => {});
};
document.addEventListener("play", onPlay, true);
unloads.add(() => document.removeEventListener("play", onPlay, true));

const writeState = (force = false) => {
	const time = currentTime();
	const playing = PlayState.playing;
	const trackId = String(PlayState.playbackContext?.actualProductId ?? "");
	if (trackId !== lastTrackId) {
		lastTrackId = trackId;
		track = null;
		if (trackId) void loadTrack(trackId);
	}
	if (!force && time === lastTime && playing === lastPlaying) return;
	lastTime = time;
	lastPlaying = playing;
	publish("state", {
		trackId,
		title: track?.title ?? "",
		artist: track?.artist ?? "",
		isrc: track?.isrc ?? "",
		positionMs: time * 1000,
		playing,
		crossfade,
		at: Date.now(),
	});
};

const poll = setInterval(() => writeState(), 50);
unloads.add(() => clearInterval(poll));
