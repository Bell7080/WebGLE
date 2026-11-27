/**
 * v0.46.0 경량화가 결과를 비트 하나도 바꾸지 않는지 본다.
 *
 * - `computeSkinMatrices`는 기준 자세에서 나오는 값을 기억해 다시 쓴다. 예전 식(아래 `reference`)과
 *   모든 행렬 성분이 `Object.is`로 같아야 한다. 같은 배열의 Bone을 고치면 다시 구해야 한다.
 * - `update`·`updateSkin`의 `output: false`는 결과만 건너뛴다. 마지막 걸음만 결과를 내고 필요하면
 *   `flush`로 채운 쪽이, 매 걸음 결과를 낸 쪽과 프레임마다 같은 값을 내야 한다.
 */
import { describe, expect, it } from "vitest";
import { Puppet } from "../src/runtime";
import { createEmptyProject, type DeformMode, type PuppetBone } from "../src/core/format";
import { createGridMesh, vertexCount } from "../src/core/mesh";
import { applyInfluence, normalizeWeights } from "../src/core/weight";
import { findPreset } from "../src/presets";
import { evaluateAnimation, deformModesFor } from "../src/core/animation";
import { sortByHierarchy } from "../src/core/skeleton";
import {
  IDENTITY, NO_DELTA, applyPoint, compose, computeSkinMatrices, invert, multiply, restWorldTransforms,
  type BoneDelta, type Mat2D,
} from "../src/core/skeleton/transform";
import { CREATURES } from "./creatures.fixture";

/** v0.45.0까지의 `computeSkinMatrices` 그대로. */
function reference(
  bones: readonly PuppetBone[],
  deltas: ReadonlyMap<string, BoneDelta>,
  deformModes: ReadonlyMap<string, DeformMode> = new Map(),
): Map<string, Mat2D> {
  const rest = restWorldTransforms(bones);
  const world = new Map<string, Mat2D>();
  const skin = new Map<string, Mat2D>();
  for (const bone of sortByHierarchy(bones)) {
    const restWorld = rest.get(bone.id) ?? IDENTITY;
    const parentRest = bone.parentId ? rest.get(bone.parentId) : undefined;
    const parentWorld = bone.parentId ? world.get(bone.parentId) : undefined;
    const local = parentRest ? multiply(invert(parentRest), restWorld) : restWorld;
    const deform = deformModes.get(bone.id) ?? bone.deform;
    if (deform === "fixed") {
      world.set(bone.id, restWorld);
      skin.set(bone.id, IDENTITY);
      continue;
    }
    const delta = deltas.get(bone.id) ?? NO_DELTA;
    const deltaMatrix = compose(delta.x, delta.y, delta.rotation, delta.scaleX, delta.scaleY);
    let boneWorld = multiply(parentWorld ?? IDENTITY, multiply(local, deltaMatrix));
    if (deform === "pinnedSoft") {
      const movedAnchor = applyPoint(boneWorld, 0, 0);
      const normalWorld = boneWorld;
      boneWorld = { ...boneWorld, tx: boneWorld.tx + restWorld.tx - movedAnchor.x, ty: boneWorld.ty + restWorld.ty - movedAnchor.y };
      const pinnedSkin = multiply(boneWorld, invert(restWorld));
      pinnedSkin.pin = { anchorX: restWorld.tx, anchorY: restWorld.ty, normal: multiply(normalWorld, invert(restWorld)) };
      world.set(bone.id, boneWorld);
      skin.set(bone.id, pinnedSkin);
      continue;
    }
    world.set(bone.id, boneWorld);
    skin.set(bone.id, multiply(boneWorld, invert(restWorld)));
  }
  return skin;
}

const FIELDS = ["a", "b", "c", "d", "tx", "ty"] as const;

function sameMatrices(a: Map<string, Mat2D>, b: Map<string, Mat2D>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, m] of a) {
    const n = b.get(id);
    if (!n) return false;
    for (const key of FIELDS) if (!Object.is(m[key], n[key])) return false;
    if (!!m.pin !== !!n.pin) return false;
    if (m.pin && n.pin) {
      if (!Object.is(m.pin.anchorX, n.pin.anchorX) || !Object.is(m.pin.anchorY, n.pin.anchorY)) return false;
      for (const key of FIELDS) if (!Object.is(m.pin.normal[key], n.pin.normal[key])) return false;
    }
  }
  return true;
}

function bitsEqual(a: Float32Array, b: Float32Array): boolean {
  if (a.length !== b.length) return false;
  const x = new Uint32Array(a.buffer, a.byteOffset, a.length);
  const y = new Uint32Array(b.buffer, b.byteOffset, b.length);
  for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return false;
  return true;
}

const MODES: DeformMode[] = ["soft", "rigid", "fixed", "pinnedSoft"];

function projectOf(name: string) {
  const [bones] = CREATURES[name]!;
  const p = createEmptyProject({ name, width: 220, height: 360 });
  p.bones = structuredClone(bones);
  p.bones.forEach((bone, index) => { bone.deform = MODES[index % MODES.length]!; });
  const mesh = createGridMesh(220, 360, "low");
  let map = {};
  for (const bone of p.bones) {
    map = applyInfluence(map, bone.id, mesh, {
      x1: bone.x, y1: bone.y, x2: bone.x, y2: bone.y, radius: 55, strength: 1, softness: 0.6,
    });
  }
  p.mesh = { ...mesh, weights: normalizeWeights(map, vertexCount(mesh)) };
  for (const id of ["idle", "walk", "attack", "hit"]) {
    const animation = structuredClone(findPreset(id)!.animation);
    if (id === "hit") animation.deform = { [p.bones[0]!.id]: "rigid" };
    p.animations[id] = animation;
  }
  return p;
}

describe("기준 자세 캐시", () => {
  it("모든 캐릭터·동작·시각에서 예전 식과 행렬이 비트 단위로 같다", () => {
    for (const name of Object.keys(CREATURES)) {
      const project = projectOf(name);
      for (const animation of Object.values(project.animations)) {
        const modes = deformModesFor(project.bones, animation);
        for (let frame = 0; frame < 40; frame += 1) {
          const deltas = evaluateAnimation(animation, project.bones, frame / 23, 1, frame % 2 === 0);
          expect(sameMatrices(computeSkinMatrices(project.bones, deltas, modes), reference(project.bones, deltas, modes))).toBe(true);
        }
      }
    }
  });

  it("같은 배열의 Bone 기준 자세를 고치면 다시 구한다", () => {
    const project = projectOf(Object.keys(CREATURES)[0]!);
    const deltas = evaluateAnimation(project.animations.walk!, project.bones, 0.3, 1, false);
    computeSkinMatrices(project.bones, deltas);
    project.bones[1]!.x += 7;
    project.bones[2]!.rotation += 0.4;
    expect(sameMatrices(computeSkinMatrices(project.bones, deltas), reference(project.bones, deltas))).toBe(true);
    project.bones[3]!.parentId = project.bones[0]!.id;
    expect(sameMatrices(computeSkinMatrices(project.bones, deltas), reference(project.bones, deltas))).toBe(true);
  });
});

describe("결과를 건너뛰는 걸음", () => {
  for (const gpu of [true, false]) {
    it(`${gpu ? "updateSkin" : "update"}: 마지막 걸음만 결과를 내도 매 프레임 결과가 같다`, () => {
      for (const name of Object.keys(CREATURES)) {
        const project = projectOf(name);
        const every = Puppet.fromProject(structuredClone(project));
        const last = Puppet.fromProject(structuredClone(project));
        const names = Object.keys(project.animations);
        let skipped = 0;
        for (let frame = 0; frame < 200; frame += 1) {
          // 이벤트 콜백처럼 **걸음 사이에서** 블렌드로 새 동작을 틀면, 건너뛴 걸음의 자세가 출발점이 된다.
          const switching = frame % 13 === 0;
          const steps = switching ? 3 : 1 + (frame % 3);
          let expected: Float32Array | null = null;
          let actual: Float32Array | null = null;
          for (let s = 0; s < steps; s += 1) {
            if (switching && s === 1) {
              const index = (frame / 13) % names.length;
              const options = { transition: frame % 39 === 0 ? "cut" : "blend", transitionDuration: 0.6, next: names[(index + 1) % names.length] } as const;
              every.play(names[index]!, options);
              last.play(names[index]!, options);
            }
            const output = s === steps - 1;
            const a = gpu ? every.updateSkin(1 / 70) : every.update(1 / 70);
            const b = gpu ? last.updateSkin(1 / 70, { output }) : last.update(1 / 70, { output });
            if (a) expected = gpu ? (a as any).palette ?? (a as any).vertices : a as Float32Array;
            if (!b && !output) skipped += 1;
            if (b) actual = gpu ? (b as any).palette ?? (b as any).vertices : b as Float32Array;
            else if (output) {
              const flushed = gpu ? last.flushSkin() : last.flush();
              if (flushed) actual = gpu ? (flushed as any).palette ?? (flushed as any).vertices : flushed as Float32Array;
            }
          }
          if (expected || actual) expect(bitsEqual(expected!, actual!)).toBe(true);
        }
        expect(skipped).toBeGreaterThan(0);
      }
    });
  }
});
