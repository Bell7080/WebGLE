/**
 * GPU 스키닝 표가 CPU 스키닝(`skinVertices`)과 같은 정점을 만드는지 본다.
 *
 * 게임은 정점 셰이더로 `applySkinTable`과 같은 식을 돌린다. 여기서 두 경로가 프레임마다 같은
 * 정점을 내면, 화면의 애니메이션도 바뀌지 않는다.
 */
import { describe, expect, it } from "vitest";
import { Puppet } from "../src/runtime";
import { createEmptyProject, type DeformMode } from "../src/core/format";
import { createGridMesh, vertexCount } from "../src/core/mesh";
import { applyInfluence, normalizeWeights } from "../src/core/weight";
import { findPreset } from "../src/presets";
import { applySkinTable, buildSkinTable } from "../src/core/skeleton/gpuSkin";
import { CREATURES } from "./creatures.fixture";

/** 관절마다 둘레를 칠해 정점 하나가 여러 관절을 받게 만든다. */
function projectOf(name: string, modes: Record<number, DeformMode> = {}, overrides: Record<number, DeformMode> = {}) {
  const [bones] = CREATURES[name]!;
  const p = createEmptyProject({ name, width: 220, height: 360 });
  p.bones = structuredClone(bones);
  p.bones.forEach((bone, index) => { if (modes[index]) bone.deform = modes[index]!; });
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
    if (id === "idle" || id === "hit") {
      animation.deform = Object.fromEntries(
        Object.entries(overrides).map(([index, mode]) => [p.bones[Number(index)]!.id, mode]),
      );
    }
    p.animations[id] = animation;
  }
  return p;
}

function maxDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff = Math.max(diff, Math.abs(a[i]! - b[i]!));
  return diff;
}

/** 같은 묶음 둘을 한쪽은 `update`, 한쪽은 `updateSkin`으로 굴려 프레임마다 정점을 맞춘다. */
function compare(project: ReturnType<typeof projectOf>, script: (puppet: Puppet, frame: number) => void) {
  const cpu = Puppet.fromProject(structuredClone(project));
  const gpu = Puppet.fromProject(structuredClone(project));
  let worst = 0;
  let palettes = 0;
  let vertexFrames = 0;
  for (let frame = 0; frame < 240; frame += 1) {
    script(cpu, frame);
    script(gpu, frame);
    const expected = cpu.update(1 / 60);
    const skin = gpu.updateSkin(1 / 60);
    if (!expected || !skin) {
      expect(skin === null).toBe(expected === null);
      continue;
    }
    const actual = skin.mode === "palette"
      ? applySkinTable(gpu.restVertices, skin.table, skin.palette)
      : skin.vertices;
    if (skin.mode === "palette") palettes += 1;
    else vertexFrames += 1;
    worst = Math.max(worst, maxDiff(expected, actual));
  }
  return { worst, palettes, vertexFrames };
}

describe("GPU 스키닝 표", () => {
  for (const name of Object.keys(CREATURES)) {
    it(`${name}: 모든 관절이 soft일 때 CPU와 같은 정점`, () => {
      const result = compare(projectOf(name), (puppet, frame) => {
        if (frame === 0) puppet.play("walk");
        if (frame === 120) puppet.play("attack");
      });
      expect(result.palettes).toBeGreaterThan(120);
      expect(result.vertexFrames).toBe(0);
      expect(result.worst).toBeLessThan(1e-3);
    });
  }

  it("위치 고정·완전 고정·통째 이동이 섞여도 같다", () => {
    const name = Object.keys(CREATURES)[0]!;
    const count = CREATURES[name]![0].length;
    const modes: Record<number, DeformMode> = { 1: "rigid", [count - 1]: "fixed" };
    const overrides: Record<number, DeformMode> = { [count - 2]: "pinnedSoft", [count - 3]: "pinnedSoft" };
    const project = projectOf(name, modes, overrides);
    // 위치 고정이 실제로 감쇠 계수를 만들고, 완전 고정·통째 이동이 정점을 갖는지부터 본다.
    const idle = Puppet.fromProject(structuredClone(project)).skinTable("idle")!;
    expect(idle.normal.some((value) => value > 0)).toBe(true);
    const result = compare(project, (puppet, frame) => {
      if (frame === 0) puppet.play("idle");
      if (frame === 80) puppet.play("hit", { next: "idle" });
      if (frame === 160) puppet.play("walk");
    });
    expect(result.worst).toBeLessThan(1e-3);
  });

  it("같은 고정 방식끼리의 블렌드는 행렬을 섞어도 정점을 섞은 것과 같다", () => {
    const name = Object.keys(CREATURES)[1]!;
    const result = compare(projectOf(name), (puppet, frame) => {
      if (frame === 0) puppet.play("walk");
      if (frame === 60) puppet.play("attack", { transition: "blend", transitionDuration: 0.3 });
    });
    expect(result.palettes).toBeGreaterThan(60);
    expect(result.vertexFrames).toBe(0);
    expect(result.worst).toBeLessThan(1e-3);
  });

  it("고정 방식이 바뀌는 블렌드는 그 구간만 정점으로 섞는다", () => {
    const name = Object.keys(CREATURES)[0]!;
    const count = CREATURES[name]![0].length;
    const project = projectOf(name, {}, { [count - 1]: "pinnedSoft" });
    const result = compare(project, (puppet, frame) => {
      if (frame === 0) puppet.play("idle");
      if (frame === 60) puppet.play("walk", { transition: "blend", transitionDuration: 0.2 });
      if (frame === 150) puppet.play("idle", { transition: "blend", transitionDuration: 0.2 });
    });
    expect(result.palettes).toBeGreaterThan(200);
    expect(result.vertexFrames).toBeGreaterThan(0);
    expect(result.worst).toBeLessThan(1e-3);
  });

  it("한 정점이 관절을 넷보다 많이 받으면 표를 만들지 않는다", () => {
    const project = projectOf(Object.keys(CREATURES)[0]!);
    const mesh = project.mesh!;
    const ids = project.bones.slice(0, 5).map((bone) => bone.id);
    const full = { ...mesh, vertices: createGridMesh(220, 360, "low").vertices, weights: mesh.weights.map(() => ({ boneIds: ids, weights: ids.map(() => 0.2) })) };
    expect(buildSkinTable(full as never, project.bones, new Map())).toBeNull();
    const puppet = Puppet.fromProject(project);
    puppet.play("walk");
    expect(puppet.updateSkin(1 / 60)?.mode).toBe("palette");
  });
});
