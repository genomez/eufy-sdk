import { RbspReader, skipHevcProfileTierLevel } from "../p2p/annexb.js";

interface Sps {
  id: number;
  pocBits: number;
  separateColourPlane: boolean;
}

interface Pps {
  id: number;
  spsId: number;
  outputFlag: boolean;
  extraBits: number;
}

type Picture =
  { kind: "idr" | "p"; ppsId: number; pocBits: number; lsb: number } | { kind: "none" | "invalid" | "unsupported" };

function readSps(nal: Buffer): Sps | undefined {
  const r = new RbspReader(nal, 2, 256);
  r.u(4);
  const subLayers = r.u(3);
  r.u(1);
  if (subLayers > 6) return;
  skipHevcProfileTierLevel(r, subLayers);
  const id = r.ue();
  const chroma = r.ue();
  const separateColourPlane = chroma === 3 && r.u(1) === 1;
  r.ue();
  r.ue();
  if (r.u(1)) for (let i = 0; i < 4; i++) r.ue();
  const lumaDepth = r.ue();
  const chromaDepth = r.ue();
  const pocBits = r.ue() + 4;
  if (!r.failed && id <= 15 && chroma <= 3 && lumaDepth <= 8 && chromaDepth <= 8 && pocBits <= 16)
    return { id, pocBits, separateColourPlane };
}

function readPps(nal: Buffer): Pps | undefined {
  const r = new RbspReader(nal, 2, 32);
  const id = r.ue();
  const spsId = r.ue();
  r.u(1);
  const outputFlag = r.u(1) === 1;
  const extraBits = r.u(3);
  if (!r.failed && id <= 63 && spsId <= 15) return { id, spsId, outputFlag, extraBits };
}

/** Read the first slice of a single-layer IDR or TRAIL_R P picture. TRAIL_N and non-IDR I pictures are unsupported. */
export class LiveHevcPoc {
  private readonly sps = new Map<number, Sps>();
  private readonly pps = new Map<number, Pps>();

  read(nals: readonly Buffer[], anchored: boolean): Picture {
    let picture: Picture = { kind: "none" };
    for (const nal of nals) {
      if (nal.length < 2 || (nal[0]! & 0x80) !== 0 || (nal[1]! & 7) === 0) return { kind: "invalid" };
      const type = (nal[0]! >> 1) & 63;
      if (type === 33 || type === 34 || type < 32) {
        if ((nal[0]! & 1) !== 0 || nal[1] !== 1) return { kind: "unsupported" };
      }
      if (type === 33) {
        const sps = readSps(nal);
        if (!sps) return { kind: "invalid" };
        this.sps.set(sps.id, sps);
      } else if (type === 34) {
        const pps = readPps(nal);
        if (!pps) return { kind: "invalid" };
        this.pps.set(pps.id, pps);
      } else if (type < 32) {
        const idr = type === 19 || type === 20;
        if (!anchored && !idr && picture.kind === "none") continue;
        if (!idr && type !== 1) return { kind: "unsupported" };
        const r = new RbspReader(nal, 2, 32);
        const first = r.u(1) === 1;
        if (r.failed) return { kind: "invalid" };
        if (!first && picture.kind === (idr ? "idr" : "p")) continue;
        if (!first || picture.kind !== "none") return { kind: "unsupported" };
        if (idr) r.u(1);
        const ppsId = r.ue();
        const pps = this.pps.get(ppsId);
        const sps = pps && this.sps.get(pps.spsId);
        if (!pps || !sps || r.failed) return { kind: "invalid" };
        r.u(pps.extraBits);
        const sliceType = r.ue();
        if (pps.outputFlag) r.u(1);
        if (sps.separateColourPlane) r.u(2);
        const lsb = idr ? 0 : r.u(sps.pocBits);
        if (r.failed) return { kind: "invalid" };
        if (sliceType !== (idr ? 2 : 1)) return { kind: "unsupported" };
        picture = { kind: idr ? "idr" : "p", ppsId, pocBits: sps.pocBits, lsb };
      }
    }
    return picture;
  }
}
