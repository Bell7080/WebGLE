/**
 * GPU 스키닝용 계산. (게임 성능 — 정점 스키닝을 정점 셰이더로 옮긴다)
 *
 * `skinVertices`는 정점마다 관절 행렬을 섞는다. 행렬은 프레임마다 바뀌지만 **정점마다 어느 행렬을
 * 얼마나 섞는지**는 고정 방식(deformModes)이 같으면 바뀌지 않는다 — 위치 고정의 감쇠도 기준 자세의
 * 거리와 칠한 가중치에서만 나온다. 그래서 그 계수를 한 번 표(`SkinTable`)로 굽고, 매 프레임에는
 * 관절 수만큼의 행렬(`palette`)만 넘기면 정점 셰이더가 같은 결과를 만든다.
 *
 * 한 정점의 위치는 이렇게 정리된다(`skinVertices`와 같은 식을 행렬에 대해 선형으로 펼친 것):
 *
 *   p = (1 − Σ(a_k + b_k))·v + Σ (a_k·N_k + b_k·M_k)·v
 *
 * M은 관절의 스킨 행렬, N은 위치 고정(pinnedSoft) 보정 전 행렬이다. 고정이 없는 관절은 a가 0이다.
 * 가중치가 없거나 완전 고정이 주인인 정점은 계수가 모두 0이라 원래 자리에 남는다.
 */
import type { DeformMode, PuppetBone, PuppetMesh } from "../format/types";
import { IDENTITY, pinRadius, restWorldTransforms, type Mat2D } from "./transform";

/** 정점 하나가 받을 수 있는 관절 수. 넘으면 표를 만들지 않고 CPU로 계산한다. */
export const SKIN_MAX_INFLUENCES = 4;
/** 관절 하나가 palette에서 차지하는 수. vec4 셋 — [Ma Mb Mc Md] [Mtx Mty Na Nb] [Nc Nd Ntx Nty]. */
export const SKIN_PALETTE_STRIDE = 12;

/** 고정 방식이 같은 동안 바뀌지 않는 정점별 계수. 정점 순서와 짝이 맞는다. */
export interface SkinTable {
  /** 정점마다 관절 번호 4개(`bones` 배열의 순서). 쓰지 않는 칸은 0이고 계수도 0이다. */
  readonly bones: Float32Array;
  /** 위치 고정 보정 전 행렬(N)에 곱할 계수. */
  readonly normal: Float32Array;
  /** 스킨 행렬(M)에 곱할 계수. */
  readonly posed: Float32Array;
}

/** 고정 방식 묶음을 가르는 키. 같은 키면 같은 표를 쓴다. */
export function deformKey(bones: readonly PuppetBone[], deformModes: ReadonlyMap<string, DeformMode>): string {
  let key = "";
  for (const bone of bones) key += (deformModes.get(bone.id) ?? bone.deform) + ",";
  return key;
}

/**
 * `skinVertices`와 같은 판정으로 정점별 계수를 굽는다.
 *
 * 한 정점이 `SKIN_MAX_INFLUENCES`보다 많은 관절을 받으면 null이다 — 잘라 내면 모양이 달라지므로
 * 그 캐릭터는 지금처럼 CPU로 계산한다.
 */
export function buildSkinTable(
  mesh: PuppetMesh,
  bones: readonly PuppetBone[],
  deformModes: ReadonlyMap<string, DeformMode>,
): SkinTable | null {
  const count = mesh.vertices.length / 2;
  const indexOf = new Map<string, number>();
  bones.forEach((bone, index) => indexOf.set(bone.id, index));
  const modeOf = (boneId: string): DeformMode | undefined => {
    const bone = indexOf.has(boneId) ? bones[indexOf.get(boneId)!] : undefined;
    return deformModes.get(boneId) ?? bone?.deform;
  };

  // 위치 고정의 기준점은 기준 자세의 관절 자리다(`computeSkinMatrices`의 pin.anchor).
  const rest = restWorldTransforms(bones);
  const pins = new Map<string, { x: number; y: number; radius: number }>();
  for (const bone of bones) {
    if (modeOf(bone.id) !== "pinnedSoft") continue;
    const anchor = rest.get(bone.id)!;
    pins.set(bone.id, { x: anchor.tx, y: anchor.ty, radius: pinRadius(mesh, bone.id, anchor.tx, anchor.ty) });
  }

  const table: SkinTable = {
    bones: new Float32Array(count * SKIN_MAX_INFLUENCES),
    normal: new Float32Array(count * SKIN_MAX_INFLUENCES),
    posed: new Float32Array(count * SKIN_MAX_INFLUENCES),
  };

  for (let i = 0; i < count; i += 1) {
    const x = mesh.vertices[i * 2] ?? 0;
    const y = mesh.vertices[i * 2 + 1] ?? 0;
    const vertexWeight = mesh.weights[i];
    if (!vertexWeight || vertexWeight.boneIds.length === 0) continue;

    // ↓ 판정 순서와 조건은 `skinVertices`를 그대로 옮긴 것이다. 한쪽만 고치면 GPU와 CPU가 갈린다.
    // skinVertices는 고정 방식을 넘겨받은 지도에서만 읽는다(관절 기본값으로 되돌아가지 않는다).
    let fixedSlot = -1;
    let fixedWeight = 0;
    let nonFixedTopWeight = 0;
    let rigidSlot = -1;
    let rigidWeight = 0;
    let topWeight = 0;
    for (let slot = 0; slot < vertexWeight.boneIds.length; slot += 1) {
      const boneId = vertexWeight.boneIds[slot];
      const weight = vertexWeight.weights[slot] ?? 0;
      if (weight > topWeight) topWeight = weight;
      const mode = boneId ? deformModes.get(boneId) : undefined;
      if (mode === "fixed" && weight > fixedWeight) {
        fixedSlot = slot;
        fixedWeight = weight;
      } else if (mode !== "fixed" && weight > nonFixedTopWeight) {
        nonFixedTopWeight = weight;
      }
      if (boneId && mode === "rigid" && weight > rigidWeight) {
        rigidSlot = slot;
        rigidWeight = weight;
      }
    }
    if (fixedSlot >= 0 && fixedWeight > nonFixedTopWeight) continue;
    const base = i * SKIN_MAX_INFLUENCES;
    if (rigidSlot >= 0 && rigidWeight >= topWeight) {
      const index = indexOf.get(vertexWeight.boneIds[rigidSlot]!);
      if (index === undefined) continue;
      table.bones[base] = index;
      table.posed[base] = 1;
      continue;
    }

    let sumWeight = 0;
    let used = 0;
    for (let slot = 0; slot < vertexWeight.boneIds.length; slot += 1) {
      const boneId = vertexWeight.boneIds[slot];
      const weight = vertexWeight.weights[slot] ?? 0;
      const index = boneId ? indexOf.get(boneId) : undefined;
      if (index === undefined || weight <= 0) continue;
      if (used >= SKIN_MAX_INFLUENCES) return null;
      const pin = pins.get(boneId!);
      let strength = 1;
      if (pin) {
        const distance = Math.hypot(x - pin.x, y - pin.y);
        const falloff = pin.radius <= 0 ? 1 : Math.max(0, 1 - distance / pin.radius);
        strength = Math.min(1, weight * falloff);
      }
      table.bones[base + used] = index;
      table.posed[base + used] = weight * strength;
      table.normal[base + used] = weight * (1 - strength);
      sumWeight += weight;
      used += 1;
    }
    if (sumWeight <= 0) continue;
    for (let k = 0; k < used; k += 1) {
      table.posed[base + k]! /= sumWeight;
      table.normal[base + k]! /= sumWeight;
    }
  }
  return table;
}

/** 스킨 행렬을 관절 순서대로 palette에 쓴다. 고정 보정이 없는 관절은 N에도 M을 둔다. */
export function writeSkinPalette(
  bones: readonly PuppetBone[],
  skinMatrices: ReadonlyMap<string, Mat2D>,
  out?: Float32Array,
): Float32Array {
  const size = bones.length * SKIN_PALETTE_STRIDE;
  const palette = out && out.length === size ? out : new Float32Array(size);
  for (let index = 0; index < bones.length; index += 1) {
    const posed = skinMatrices.get(bones[index]!.id) ?? IDENTITY;
    const normal = posed.pin?.normal ?? posed;
    const o = index * SKIN_PALETTE_STRIDE;
    palette[o] = posed.a;
    palette[o + 1] = posed.b;
    palette[o + 2] = posed.c;
    palette[o + 3] = posed.d;
    palette[o + 4] = posed.tx;
    palette[o + 5] = posed.ty;
    palette[o + 6] = normal.a;
    palette[o + 7] = normal.b;
    palette[o + 8] = normal.c;
    palette[o + 9] = normal.d;
    palette[o + 10] = normal.tx;
    palette[o + 11] = normal.ty;
  }
  return palette;
}

/**
 * 정점 셰이더가 하는 계산을 CPU에서 똑같이 한다.
 *
 * 블렌드 도중 고정 방식이 바뀌어 행렬끼리 섞을 수 없을 때와, 셰이더와 `skinVertices`가 같은지
 * 확인할 때 쓴다.
 */
export function applySkinTable(
  rest: ArrayLike<number>,
  table: SkinTable,
  palette: ArrayLike<number>,
  out?: Float32Array,
): Float32Array {
  const result = out && out.length === rest.length ? out : new Float32Array(rest.length);
  const count = rest.length / 2;
  for (let i = 0; i < count; i += 1) {
    const x = rest[i * 2]!;
    const y = rest[i * 2 + 1]!;
    let px = 0;
    let py = 0;
    let total = 0;
    for (let k = 0; k < SKIN_MAX_INFLUENCES; k += 1) {
      const slot = i * SKIN_MAX_INFLUENCES + k;
      const b = table.posed[slot]!;
      const a = table.normal[slot]!;
      if (a === 0 && b === 0) continue;
      const o = table.bones[slot]! * SKIN_PALETTE_STRIDE;
      px += b * (palette[o]! * x + palette[o + 2]! * y + palette[o + 4]!) + a * (palette[o + 6]! * x + palette[o + 8]! * y + palette[o + 10]!);
      py += b * (palette[o + 1]! * x + palette[o + 3]! * y + palette[o + 5]!) + a * (palette[o + 7]! * x + palette[o + 9]! * y + palette[o + 11]!);
      total += a + b;
    }
    result[i * 2] = px + (1 - total) * x;
    result[i * 2 + 1] = py + (1 - total) * y;
  }
  return result;
}
