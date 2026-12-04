import { LunaUnload, Tracer } from "@luna/core";
import { MediaItem, PlayState } from "@luna/lib";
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

const loadTrack = async (trackId: string) => {
	const item = await MediaItem.fromPlaybackContext().catch(() => undefined);
	const tidal = item?.tidalItem;
	if (!tidal || String(tidal.id) !== trackId) return;
	const version = (tidal as { version?: string }).version;
	track = {
		trackId,
		title: version ? `${tidal.title} (${version})` : (tidal.title ?? ""),
		artist: tidal.artist?.name ?? tidal.artists?.[0]?.name ?? "",
		isrc: tidal.isrc ?? "",
	};
	writeState(true);
};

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
		at: Date.now(),
	});
};

const poll = setInterval(() => writeState(), 50);
unloads.add(() => clearInterval(poll));
