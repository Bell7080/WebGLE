import type { DeformMode, PuppetBone, PuppetMesh } from "../format/types";
import { sortByHierarchy } from "./index";

/** 2D 아핀 변환. [a c tx / b d ty / 0 0 1] */
export interface Mat2D {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
  /** 위치 고정용 내부 정보. 기준점에서 멀어질수록 normal 행렬로 되돌릴 때만 사용한다. */
  pin?: { anchorX: number; anchorY: number; normal: Mat2D };
}

export const IDENTITY: Mat2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

export function multiply(m: Mat2D, n: Mat2D): Mat2D {
  return {
    a: m.a * n.a + m.c * n.b,
    b: m.b * n.a + m.d * n.b,
    c: m.a * n.c + m.c * n.d,
    d: m.b * n.c + m.d * n.d,
    tx: m.a * n.tx + m.c * n.ty + m.tx,
    ty: m.b * n.tx + m.d * n.ty + m.ty,
  };
}

export function invert(m: Mat2D): Mat2D {
  const det = m.a * m.d - m.b * m.c;
  if (det === 0) return { ...IDENTITY };
  const inv = 1 / det;
  return {
    a: m.d * inv,
    b: -m.b * inv,
    c: -m.c * inv,
    d: m.a * inv,
    tx: (m.c * m.ty - m.d * m.tx) * inv,
    ty: (m.b * m.tx - m.a * m.ty) * inv,
  };
}

export function applyPoint(m: Mat2D, x: number, y: number): { x: number; y: number } {
  return { x: m.a * x + m.c * y + m.tx, y: m.b * x + m.d * y + m.ty };
}

export function compose(
  x: number,
  y: number,
  rotation: number,
  scaleX: number,
  scaleY: number,
): Mat2D {
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  return {
    a: cos * scaleX,
    b: sin * scaleX,
    c: -sin * scaleY,
    d: cos * scaleY,
    tx: x,
    ty: y,
  };
}

/** 애니메이션이 Bone에 주는 변화량. 기준 자세(rest)에 곱해진다. */
export interface BoneDelta {
  x: number;
  y: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
}

export const NO_DELTA: BoneDelta = { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 };

/** 편집기에 저장된 기준 자세의 월드 변환. */
export function restWorldTransforms(bones: readonly PuppetBone[]): Map<string, Mat2D> {
  const result = new Map<string, Mat2D>();
  for (const bone of bones) {
    result.set(bone.id, compose(bone.x, bone.y, bone.rotation, bone.scaleX, bone.scaleY));
  }
  return result;
}

/**
 * 기준 자세에서만 나오는 값. 애니메이션이 아무리 흘러도 바뀌지 않으므로 한 번 구해 다시 쓴다.
 *
 * 매 프레임 `compose`(삼각함수)·`invert`·계층 정렬을 Bone마다 다시 하던 것을 걷어 낸다.
 * 구하는 식과 순서는 예전과 글자 그대로 같아 결과는 비트 단위로 같다.
 */
interface RestBoneEntry {
  bone: PuppetBone;
  /** 정렬된 목록 안에서 부모의 자리. 부모가 없거나 목록에 없으면 -1. */
  parent: number;
  /** `parentId`는 있는데 그 부모가 기준 자세 목록에 없다 — 예전처럼 부모 행렬 없이 다룬다. */
  restWorld: Mat2D;
  /** 부모 기준 지역 변환 = 부모 기준 자세의 역 × 자기 기준 자세. */
  local: Mat2D;
  invRestWorld: Mat2D;
}

interface RestCache {
  /** 검증용 사본. 편집기가 같은 배열의 Bone을 고치면 값이 달라져 다시 구한다. */
  keys: { bone: PuppetBone; id: string; parentId: string | null | undefined; x: number; y: number; rotation: number; scaleX: number; scaleY: number }[];
  sorted: RestBoneEntry[];
}

const restCaches = new WeakMap<readonly PuppetBone[], RestCache>();

function restCacheFor(bones: readonly PuppetBone[]): RestCache {
  const cached = restCaches.get(bones);
  if (cached && restCacheValid(cached, bones)) return cached;

  const rest = restWorldTransforms(bones);
  const order = sortByHierarchy(bones);
  const indexOf = new Map<string, number>();
  const sorted: RestBoneEntry[] = [];
  for (const bone of order) {
    const restWorld = rest.get(bone.id) ?? IDENTITY;
    const parentRest = bone.parentId ? rest.get(bone.parentId) : undefined;
    const local = parentRest ? multiply(invert(parentRest), restWorld) : restWorld;
    // 예전 식은 부모의 "이번 프레임 월드"를 Map에서 찾았다. 정렬이 부모를 먼저 두므로 그 자리는
    // 이미 채워져 있고, 순환 방어로 부모가 뒤에 오면 그때는 아직 없어 undefined였다 — 같게 둔다.
    const parent = bone.parentId !== undefined && bone.parentId !== null && bone.parentId !== ""
      ? indexOf.get(bone.parentId) ?? -1
      : -1;
    indexOf.set(bone.id, sorted.length);
    sorted.push({ bone, parent, restWorld, local, invRestWorld: invert(restWorld) });
  }
  const fresh: RestCache = {
    keys: bones.map((bone) => ({
      bone,
      id: bone.id,
      parentId: bone.parentId,
      x: bone.x,
      y: bone.y,
      rotation: bone.rotation,
      scaleX: bone.scaleX,
      scaleY: bone.scaleY,
    })),
    sorted,
  };
  restCaches.set(bones, fresh);
  return fresh;
}

function restCacheValid(cache: RestCache, bones: readonly PuppetBone[]): boolean {
  if (cache.keys.length !== bones.length) return false;
  for (let index = 0; index < bones.length; index += 1) {
    const key = cache.keys[index]!;
    const bone = bones[index]!;
    if (
      key.bone !== bone || key.id !== bone.id || key.parentId !== bone.parentId ||
      key.x !== bone.x || key.y !== bone.y || key.rotation !== bone.rotation ||
      key.scaleX !== bone.scaleX || key.scaleY !== bone.scaleY
    ) return false;
  }
  return true;
}

/**
 * Bone마다 "기준 자세 → 현재 자세" 변환(스킨 행렬)을 만든다.
 * 부모가 움직이면 자식도 따라간다. (기획서 13)
 */
export function computeSkinMatrices(
  bones: readonly PuppetBone[],
  deltas: ReadonlyMap<string, BoneDelta>,
  deformModes: ReadonlyMap<string, DeformMode> = EMPTY_DEFORM_MODES,
): Map<string, Mat2D> {
  const { sorted } = restCacheFor(bones);
  const world: (Mat2D | undefined)[] = new Array(sorted.length);
  const skin = new Map<string, Mat2D>();

  for (let index = 0; index < sorted.length; index += 1) {
    const entry = sorted[index]!;
    const bone = entry.bone;
    const restWorld = entry.restWorld;
    const parentWorld = entry.parent >= 0 ? world[entry.parent] : undefined;
    const local = entry.local;

    // 애니메이션별 덮어쓰기가 있으면 저장된 공용값보다 우선한다. 정점 혼합에서만 덮어쓰기를
    // 사용하면 고정 관절 자체는 부모를 따라가므로, 발 그림과 관절점의 결과가 서로 어긋난다.
    const deform = deformModes.get(bone.id) ?? bone.deform;
    // 완전 고정은 위치와 선형 변형을 모두 버려 원래 모양과 자리를 그대로 유지한다.
    if (deform === "fixed") {
      world[index] = restWorld;
      skin.set(bone.id, IDENTITY);
      continue;
    }

    const delta = deltas.get(bone.id) ?? NO_DELTA;
    const deltaMatrix = compose(delta.x, delta.y, delta.rotation, delta.scaleX, delta.scaleY);

    let boneWorld = multiply(parentWorld ?? IDENTITY, multiply(local, deltaMatrix));

    if (deform === "pinnedSoft") {
      // 위치 고정은 현재 회전·크기를 보존하되 관절의 기준점만 원래 월드 좌표로 되돌린다.
      // 행렬 전체를 항등으로 만들면 발 위치뿐 아니라 발 모양까지 fixed처럼 굳어 버린다.
      const movedAnchor = applyPoint(boneWorld, 0, 0);
      const normalWorld = boneWorld;
      boneWorld = {
        ...boneWorld,
        tx: boneWorld.tx + restWorld.tx - movedAnchor.x,
        ty: boneWorld.ty + restWorld.ty - movedAnchor.y,
      };
      // 정점 단계에서 가중치와 기준점 거리에 따라 고정 보정을 감쇠할 수 있도록
      // 보정 전 행렬도 함께 둔다. 저장 포맷에는 들어가지 않는 계산 중 메타데이터다.
      const pinnedSkin = multiply(boneWorld, entry.invRestWorld);
      pinnedSkin.pin = {
        anchorX: restWorld.tx,
        anchorY: restWorld.ty,
        normal: multiply(normalWorld, entry.invRestWorld),
      };
      world[index] = boneWorld;
      skin.set(bone.id, pinnedSkin);
      continue;
    }

    world[index] = boneWorld;
    skin.set(bone.id, multiply(boneWorld, entry.invRestWorld));
  }

  return skin;
}

const EMPTY_DEFORM_MODES: ReadonlyMap<string, DeformMode> = new Map();

/**
 * 위치 고정 반경 캐시. 가중치 배열이 바뀌면(칠하기 등) 새 배열이 되므로 저절로 다시 센다.
 * 키는 관절과 기준점 좌표다. 같은 관절이라도 기준 자세가 달라지면 새로 센다.
 */
const pinRadiusCache = new WeakMap<PuppetMesh["weights"], Map<string, number>>();

export function pinRadius(mesh: PuppetMesh, boneId: string, anchorX: number, anchorY: number): number {
  let byBone = pinRadiusCache.get(mesh.weights);
  if (!byBone) {
    byBone = new Map();
    pinRadiusCache.set(mesh.weights, byBone);
  }
  const key = `${boneId}|${anchorX}|${anchorY}|${mesh.vertices.length}`;
  const cached = byBone.get(key);
  if (cached !== undefined) return cached;

  let radius = 0;
  const count = mesh.vertices.length / 2;
  for (let i = 0; i < count; i += 1) {
    const vertexWeight = mesh.weights[i];
    if (!vertexWeight) continue;
    for (let slot = 0; slot < vertexWeight.boneIds.length; slot += 1) {
      if (vertexWeight.boneIds[slot] !== boneId || (vertexWeight.weights[slot] ?? 0) <= 0) continue;
      const distance = Math.hypot((mesh.vertices[i * 2] ?? 0) - anchorX, (mesh.vertices[i * 2 + 1] ?? 0) - anchorY);
      if (distance > radius) radius = distance;
    }
  }
  byBone.set(key, radius);
  return radius;
}

/**
 * 정점을 Bone 가중치에 따라 변형한다 (Linear Blend Skinning).
 * 가중치가 없는 정점은 원본 자리에 그대로 둔다. (기획서 64의 태도와 같다)
 */
export function skinVertices(
  mesh: PuppetMesh,
  skinMatrices: ReadonlyMap<string, Mat2D>,
  out?: Float32Array,
  deformModes: ReadonlyMap<string, DeformMode> = new Map(),
  active?: ArrayLike<number> | null,
): Float32Array {
  const count = mesh.vertices.length / 2;
  const result = out && out.length === mesh.vertices.length ? out : new Float32Array(mesh.vertices.length);

  // 위치 고정 영역의 실제 반경은 별도 데이터가 없으므로, 해당 관절이 칠해진 정점 중
  // 기준점에서 가장 먼 거리를 사용한다. 이렇게 하면 가중치가 1인 넓은 영역도 시작점만
  // 강하게 붙고 외곽은 주변 움직임으로 자연스럽게 돌아간다.
  // 기준점은 원래 자세의 관절 위치라 프레임마다 바뀌지 않으므로 한 번 센 값을 다시 쓴다.
  const pinRadii = new Map<string, number>();
  for (const [boneId, matrix] of skinMatrices) {
    if (matrix.pin) pinRadii.set(boneId, pinRadius(mesh, boneId, matrix.pin.anchorX, matrix.pin.anchorY));
  }

  // 그리지 않는 정점(투명한 셀에만 속한 정점)은 계산하지 않고 원래 자리에 둔다.
  // 위의 위치 고정 반경은 칠한 영역 전체에서 정해지므로 그대로 전체를 본다.
  const skipInactive = active != null && active.length === count;
  for (let i = 0; i < count; i += 1) {
    const x = mesh.vertices[i * 2] ?? 0;
    const y = mesh.vertices[i * 2 + 1] ?? 0;
    const vertexWeight = mesh.weights[i];

    if (!vertexWeight || vertexWeight.boneIds.length === 0 || (skipInactive && !active[i])) {
      result[i * 2] = x;
      result[i * 2 + 1] = y;
      continue;
    }

    // 위치 고정(pinnedSoft)은 항등 행렬과 이웃 행렬을 비율대로 섞어 경계를 부드럽게 만든다.
    // 완전 고정(fixed)은 아래에서 주 영향인지 추가로 확인해 중심 영역까지 섞이는 일을 막는다.

    // Rigid 영역은 여러 행렬을 섞으면 형태가 찌그러지므로 하나로 통째로 움직인다.
    // 다만 **그 정점의 주인일 때만** 그렇게 한다 — 검이 살짝 걸친 정도로 스치는 자리까지
    // 검을 따라가 버리면, 정작 그 자리를 대부분 맡은 팔의 움직임이 사라진다.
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
    // 완전 고정이 이 정점의 가장 큰 영향이면 다른 부모·이웃 관절과 섞지 않는다. 정규화된
    // 가중치에 다른 관절이 남아 있어도 발의 중심 영역은 월드 기준으로 완전히 붙잡혀야 한다.
    if (fixedSlot >= 0 && fixedWeight > nonFixedTopWeight) {
      result[i * 2] = x;
      result[i * 2 + 1] = y;
      continue;
    }
    if (rigidSlot >= 0 && rigidWeight >= topWeight) {
      const rigidBoneId = vertexWeight.boneIds[rigidSlot];
      const rigidMatrix = rigidBoneId ? skinMatrices.get(rigidBoneId) : undefined;
      const moved = rigidMatrix ? applyPoint(rigidMatrix, x, y) : { x, y };
      result[i * 2] = moved.x;
      result[i * 2 + 1] = moved.y;
      continue;
    }

    let sumX = 0;
    let sumY = 0;
    let sumWeight = 0;
    for (let slot = 0; slot < vertexWeight.boneIds.length; slot += 1) {
      const boneId = vertexWeight.boneIds[slot];
      const weight = vertexWeight.weights[slot] ?? 0;
      const matrix = boneId ? skinMatrices.get(boneId) : undefined;
      if (!matrix || weight <= 0) continue;

      let moved = applyPoint(matrix, x, y);
      if (matrix.pin && boneId) {
        const radius = pinRadii.get(boneId) ?? 0;
        const distance = Math.hypot(x - matrix.pin.anchorX, y - matrix.pin.anchorY);
        // 반경이 0인 단일 정점은 기준점으로 간주한다. 그 외에는 거리와 실제 칠 가중치를
        // 함께 곱해, 시작점에서 강하고 외곽 및 옅게 칠한 부분에서 약한 위치 고정을 만든다.
        const distanceFalloff = radius <= 0 ? 1 : Math.max(0, 1 - distance / radius);
        const pinStrength = Math.min(1, weight * distanceFalloff);
        const normalMoved = applyPoint(matrix.pin.normal, x, y);
        moved = {
          x: normalMoved.x + (moved.x - normalMoved.x) * pinStrength,
          y: normalMoved.y + (moved.y - normalMoved.y) * pinStrength,
        };
      }
      sumX += moved.x * weight;
      sumY += moved.y * weight;
      sumWeight += weight;
    }

    if (sumWeight <= 0) {
      result[i * 2] = x;
      result[i * 2 + 1] = y;
    } else {
      result[i * 2] = sumX / sumWeight;
      result[i * 2 + 1] = sumY / sumWeight;
    }
  }

  return result;
}
