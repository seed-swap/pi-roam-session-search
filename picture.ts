import { promisify } from "node:util";
import { crc32, deflate } from "node:zlib";
import { invalid } from "@earendil-works/pi-roam/v1";
import type { Volume } from "./volume.ts";

/** Elanor light sender colours, in chapter order. */
const palette = [0x246585, 0xa7292c, 0x296c4d, 0x6743a5, 0x17696d, 0x805907];
/** Three by five bitmap numerals. No fonts or external renderer on the server. */
const digits = ["75557", "26227", "71747", "71717", "55711", "74717", "74757", "71111", "75757", "75717"];
/** PNG chunks cover both the four-letter tag and payload with the checksum. */
function chunk(tag: string, data: Buffer) {
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length);
	out.write(tag, 4);
	data.copy(out, 8);
	out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
	return out;
}
/** Independent vertical lanes start at the actual cut. Only inputs, cuts and annotations need a mark. */
export async function picture(v: Volume, equal = false) {
	const points = new Map<number, { x: number; y: number }>();
	const branches = v.branches.toSorted((a, b) =>
		a.detail.address.localeCompare(b.detail.address, "en", { numeric: true }),
	);
	let width = 0,
		bottom = 0;
	const lanes = branches.map(({ detail, own, color }) => {
		const span = Math.max(54, detail.address.length * 12 + 16),
			x = width + Math.floor(span / 2);
		width += span;
		const source = detail.from?.step ? points.get(detail.from.step) : undefined;
		const start = (source?.y ?? 0) + 25;
		let y = start,
			tokens = 0;
		for (const s of own) {
			if (s.kind === "input" || s.notes.length || s.checkpoints.length || s.branches.length || s === own.at(-1)) {
				y += equal ? 34 : 18 + Math.sqrt(tokens) / 2;
				tokens = 0;
				points.set(s.step, { x, y });
			}
			tokens += s.tokens;
		}
		const end = y + (equal ? 20 : 18 + Math.sqrt(tokens) / 2);
		bottom = Math.max(bottom, end);
		return { x, source, start, end, own, address: detail.address, ink: palette[color]! };
	});
	if (!lanes.length) throw invalid("args", "No written branch. Try map.");
	if (width > 3000) throw invalid("args", "Too many branches for a picture. Use map.");
	const scale = Math.min(1, 2400 / bottom),
		height = Math.ceil(bottom * scale) + 64,
		stride = 3 * width + 1;
	const pixels = Buffer.alloc(stride * height, 255);
	for (let y = 0; y < height; y++) pixels[y * stride] = 0;
	const dot = (x: number, y: number, r: number, ink: number) => {
		for (let j = -r; j <= r; j++)
			for (let i = -r; i <= r; i++)
				if (i * i + j * j <= r * r) pixels.writeUIntBE(ink, Math.round(y + j) * stride + 1 + 3 * (x + i), 3);
	};
	const Y = (y: number) => Math.round(y * scale) + 40;
	for (const { x, source, start, end, ink, address } of lanes) {
		const r = address === v.shown ? 3 : 1;
		const top = source ? Y(source.y) : Y(start);
		if (source) for (let i = source.x; i < x; i++) dot(i, top, 1, ink);
		for (let j = top; j <= Y(end); j++) dot(x, j, r, ink);
		for (const [index, c] of [...address].entries()) {
			const left = x - 6 * address.length + index * 12;
			if (c === ".") dot(left + 4, 27, 2, ink);
			else
				for (const [j, row] of [...digits[Number(c)]!].entries())
					for (let i = 0; i < 3; i++) if (Number(row) & (4 >> i)) dot(left + 3 * i + 2, 15 + 3 * j, 2, ink);
		}
	}
	for (const { x, own, end, address, ink } of lanes) {
		for (const s of own) {
			const p = points.get(s.step);
			if (!p) continue;
			const y = Y(p.y);
			if (s.kind === "input") dot(x, y, 6, ink);
			if (s.notes.length || s.checkpoints.length) for (let i = -9; i <= 9; i++) dot(x + i, y, 1, ink);
		}
		if (v.shown === address) {
			dot(x, Y(end), 10, ink);
			dot(x, Y(end), 6, 0xffffff);
		}
	}
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 2;
	const png = Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		chunk("IHDR", header),
		chunk("IDAT", await promisify(deflate)(pixels)),
		chunk("IEND", Buffer.alloc(0)),
	]);
	return { type: "image", mimeType: "image/png", data: png.toString("base64") };
}
