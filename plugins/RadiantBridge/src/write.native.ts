import { mkdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = join(process.env.XDG_RUNTIME_DIR || tmpdir(), "radiant-bridge");
let serial = 0;

// Readers watch the file, so it is replaced in one rename and never seen half written.
export const writeBridgeFile = async (name: string, json: string): Promise<void> => {
	if (!/^[a-z]+$/.test(name)) throw new Error(`invalid bridge file name: ${name}`);
	await mkdir(dir, { recursive: true });
	const target = join(dir, `${name}.json`);
	const temp = `${target}.${process.pid}.${serial++}.tmp`;
	await writeFile(temp, json);
	await rename(temp, target);
};
