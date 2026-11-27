/**
 * PuppetForge Runtime Core. (기획서 40, 70의 Phase 9)
 *
 * 게임에 들어가는 부분이다. 편집기 코드는 하나도 들어오지 않는다.
 * 렌더링 엔진도 모른다 — "이 순간 정점이 어디 있어야 하는가"까지만 계산하고,
 * 실제로 그리는 것은 `runtime/phaser` 같은 어댑터가 맡는다.
 *
 * ```ts
 * const puppet = await Puppet.load("/monsters/거미.zip");
 * puppet.play("idle");
 * // 매 프레임
 * const vertices = puppet.update(dt);
 * ```
 */
import {
  parseProject,
  type PuppetAnimation,
  type PuppetMesh,
  type PuppetProject,
} from "../core/format";
import { readZip } from "../core/format/zip";
import { toUV } from "../core/mesh";

/** 렌더러가 그림 없는 셀을 빼고 그릴 때 쓰는 판정. `PuppetCreature`와 같은 기준이다. */
export { alphaVertexMask, visibleIndices } from "../core/mesh";
import { AnimationPlayer, deformModesFor, evaluateAnimation } from "../core/animation";
import { computeSkinMatrices, skinVertices, type BoneDelta, type Mat2D } from "../core/skeleton/transform";
import {
  applySkinTable,
  buildSkinTable,
  deformKey,
  SKIN_PALETTE_STRIDE,
  writeSkinPalette,
  type SkinTable,
} from "../core/skeleton/gpuSkin";
import type { DeformMode } from "../core/format";
import { SecondaryMotion } from "../core/physics/secondary";

export {
  SKIN_MAX_INFLUENCES,
  SKIN_PALETTE_STRIDE,
  applySkinTable,
  type SkinTable,
} from "../core/skeleton/gpuSkin";

/**
 * `updateSkin`이 돌려주는 한 프레임.
 *
 * `palette`면 관절 행렬만 넘기고 정점 셰이더가 `table`로 정점을 옮긴다. 블렌드 도중 고정 방식이
 * 바뀌는 짧은 구간이나 표를 만들 수 없는 캐릭터는 `vertices`로 CPU가 계산한 정점을 준다.
 * 돌려주는 배열은 매번 같은 것을 다시 쓴다.
 */
export type PuppetSkinFrame =
  | { mode: "palette"; table: SkinTable; palette: Float32Array }
  | { mode: "vertices"; vertices: Float32Array };

export type {
  PuppetAnimation,
  PuppetBone,
  PuppetMesh,
  PuppetProject,
  VertexWeight,
} from "../core/format";

/** 내보낸 묶음 안의 JSON 파일 이름. */
const JSON_NAME = "puppet.json";

export class PuppetLoadError extends Error {}

/** 재생 시작 옵션. 안 주면 파일에 저장된 값을 쓴다. */
export interface PlayOptions {
  /** 재생 속도 배율. 파일의 `speed`를 덮어쓴다. */
  speed?: number;
  /** 움직임 크기 배율. 파일의 `strength`를 덮어쓴다. */
  strength?: number;
  /** 처음부터 다시 시작할지. 이미 같은 것을 재생 중일 때만 의미가 있다. 기본 true. */
  restart?: boolean;
  /** 한 번 재생한 뒤 실제 종료 시점에 이어서 재생할 동작. */
  next?: string;
  /** 다음 자세로 즉시 자를지 현재 화면 자세에서 부드럽게 섞을지. */
  transition?: "cut" | "blend";
  /** `blend` 시간(초). 기본 0.15초. */
  transitionDuration?: number;
}

/** ZIP을 수정하지 않고 원화를 외부 파일로 공급하는 옵션. */
export interface PuppetLoadOptions {
  texture?: string | ArrayBuffer | Uint8Array | PuppetTexture;
  /** 바이트 텍스처의 파일명과 MIME을 추론할 이름. */
  textureName?: string;
}

/** 불러온 원본 이미지. 실제 디코딩은 렌더러가 한다. */
export interface PuppetTexture {
  /** 파일 이름. `character.texture`와 같다. */
  name: string;
  data: Uint8Array;
  /** 확장자로 정한 MIME. */
  type: string;
}

/**
 * 캐릭터 하나. 시간을 굴리고 정점을 계산한다.
 *
 * 화면에 그리지 않는다. `update`가 돌려주는 좌표를 렌더러에 넘기는 것은 어댑터의 몫이다.
 */
export class Puppet {
  private readonly player = new AnimationPlayer();
  private readonly secondary = new SecondaryMotion();
  private readonly listeners = new Map<string, Set<(event: string) => void>>();
  /** 매 프레임 새로 만들지 않고 다시 쓴다. */
  private buffer: Float32Array | null = null;
  private playingId: string | null = null;
  private queued: { name: string; transition: "cut" | "blend"; duration: number } | null = null;
  private blend: {
    from: BlendSource;
    elapsed: number;
    duration: number;
  } | null = null;
  /** `updateSkin`이 마지막으로 낸 행렬. 블렌드를 시작할 때 출발 자세로 쓴다. */
  private palette: Float32Array | null = null;
  private paletteTable: SkinTable | null = null;
  /** 마지막으로 낸 결과가 정점인지 행렬인지. 블렌드 출발 자세를 어느 쪽에서 뜰지 정한다. */
  private lastOutput: "vertices" | "palette" | null = null;
  private readonly completeListeners = new Set<(name: string) => void>();
  /** 렌더러가 실제로 그리는 정점. null이면 전부 계산한다. */
  private active: Uint8Array | null = null;
  /** `output: false`로 건너뛴 마지막 걸음. 결과가 필요해지면 그때 같은 순서로 계산한다. */
  private pending: PendingStep | null = null;
  /** 애니메이션마다 고정 방식 표. `modesFor` 참고. */
  private readonly modesCache = new Map<PuppetAnimation | null, ModesEntry>();

  private constructor(
    readonly project: PuppetProject,
    readonly texture: PuppetTexture | null,
  ) {
    this.player.onEvent((event) => {
      for (const listener of this.listeners.get(event) ?? []) listener(event);
      for (const listener of this.listeners.get("*") ?? []) listener(event);
    });
  }

  /**
   * 내보낸 묶음을 읽는다.
   *
   * URL 문자열을 주면 가져와서 읽고, 바이트를 주면 그대로 읽는다.
   * `.zip`이 아니라 `puppet.json` 내용을 직접 넘겨도 된다.
   */
  static async load(source: string | ArrayBuffer | Uint8Array, options: PuppetLoadOptions = {}): Promise<Puppet> {
    const bytes = await toBytes(source);

    // JSON을 그대로 넘긴 경우. ZIP은 "PK"로 시작한다.
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
      const project = readProject(bytes);
      return new Puppet(project, await externalTexture(options, project.character.texture));
    }

    let entries;
    try {
      entries = await readZip(bytes);
    } catch (error) {
      throw new PuppetLoadError(
        `묶음을 읽지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const json = entries.find((entry) => entry.name === JSON_NAME);
    if (!json) throw new PuppetLoadError(`묶음 안에 ${JSON_NAME}이 없습니다.`);

    const project = readProject(json.data);
    const image = entries.find((entry) => entry.name === project.character.texture);

    // 외부 원화를 명시하면 ZIP의 Mesh/JSON은 유지하면서 이미지 바이트만 교체한다.
    const external = await externalTexture(options, project.character.texture);
    return new Puppet(project, external ?? (
      image ? { name: image.name, data: image.data, type: mimeOf(image.name) } : null
    ));
  }

  /** 이미 읽어 둔 Puppet JSON으로 만든다. 파일을 직접 다루는 경우에 쓴다. */
  static fromProject(project: PuppetProject, texture: PuppetTexture | null = null): Puppet {
    return new Puppet(parseProject(project), texture);
  }

  get name(): string {
    return this.project.character.name;
  }

  get width(): number {
    return this.project.character.width;
  }

  get height(): number {
    return this.project.character.height;
  }

  /** 도트 그림인지. 렌더러가 텍스처 필터를 정할 때 쓴다. */
  get pixelArt(): boolean {
    return this.project.character.pixelArt;
  }

  get mesh(): PuppetMesh | null {
    return this.project.mesh;
  }

  /**
   * 렌더러가 실제로 그리는 삼각형 인덱스를 알려 준다.
   *
   * 여기 없는 정점(투명한 셀에만 속한 정점)은 매 프레임 변형 계산을 건너뛰고 원래 자리에 둔다.
   * 보이는 결과는 같고 CPU 몫만 준다. 그리지 않는 정점 좌표를 다른 용도로 읽는다면 부르지 않는다.
   * null을 주면 다시 전부 계산한다.
   */
  setDrawIndices(indices: ArrayLike<number> | null): void {
    const mesh = this.project.mesh;
    if (!mesh || !indices) {
      this.active = null;
      return;
    }
    const active = new Uint8Array(mesh.vertices.length / 2);
    for (let i = 0; i < indices.length; i += 1) active[indices[i]!] = 1;
    this.active = active;
  }

  /** 부를 수 있는 애니메이션 이름들. */
  get animations(): string[] {
    return Object.keys(this.project.animations);
  }

  /** 지금 재생 중인 이름. 멈춰 있으면 null. */
  get playing(): string | null {
    return this.playingId;
  }

  hasAnimation(name: string): boolean {
    return name in this.project.animations;
  }

  /** 텍스처 좌표. 정점 순서와 짝이 맞는다. */
  get uv(): number[] {
    const mesh = this.project.mesh;
    return mesh ? toUV(mesh, this.width, this.height) : [];
  }

  /** 변형 전 원본 정점. */
  get restVertices(): number[] {
    return this.project.mesh?.vertices ?? [];
  }

  /**
   * 재생을 시작한다.
   *
   * 없는 이름이면 아무 일도 하지 않고 `false`를 돌려준다. 오류를 던지지 않는 것은
   * 캐릭터마다 가진 동작이 다르기 때문이다 — 없으면 그냥 안 하는 편이 낫다. (기획서 64)
   */
  play(name: string, options: PlayOptions = {}): boolean {
    const animation = this.project.animations[name];
    if (!animation) return false;

    if (options.restart === false && this.playingId === name) return true;

    // 호출별 필터로 즉시 전환과 자연스러운 자세 연결을 선택한다.
    const from = options.transition === "blend" ? this.snapshot() : null;
    this.blend = from ? {
      from, elapsed: 0,
      duration: Math.max(0.001, options.transitionDuration ?? 0.15),
    } : null;
    this.player.play(animation, {
      speed: options.speed ?? animation.speed ?? 1,
      amount: options.strength ?? animation.strength ?? 1,
      mirror: animation.mirror === true,
    });
    this.playingId = name;
    this.queued = options.next ? {
      name: options.next,
      transition: options.transition ?? "cut",
      duration: Math.max(0.001, options.transitionDuration ?? 0.15),
    } : null;
    this.secondary.reset();
    return true;
  }

  stop(): void {
    this.pending = null;
    this.player.stop();
    this.playingId = null;
    this.queued = null;
    this.blend = null;
    this.secondary.reset();
  }

  /** 재생 중에 속도를 바꾼다. */
  setSpeed(speed: number): void {
    this.player.setSpeed(speed);
  }

  /** 재생 중에 움직임 크기를 바꾼다. */
  setStrength(strength: number): void {
    this.player.setAmount(strength);
  }

  /**
   * 애니메이션 이벤트를 듣는다. (기획서 42)
   * `"*"`로 등록하면 모든 이벤트를 받는다. 돌려주는 함수를 부르면 그만 듣는다.
   */
  on(event: string, listener: (event: string) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return () => set.delete(listener);
  }

  /** 비반복 모션의 실제 종료를 사용자 정의 이벤트와 충돌 없이 듣는다. */
  onComplete(listener: (name: string) => void): () => void {
    this.completeListeners.add(listener);
    return () => this.completeListeners.delete(listener);
  }

  /**
   * 시간을 dt초만큼 굴리고 변형된 정점을 돌려준다.
   *
   * Mesh가 없거나 멈춰 있으면 `null`이다. 그 경우 렌더러는 원본 그대로 두면 된다.
   * 돌려주는 배열은 매번 같은 것을 다시 쓴다 — 보관하려면 복사해야 한다.
   *
   * `output: false`면 시간·흔들림·이벤트·블렌드만 흘리고 정점은 계산하지 않고 `null`을 돌려준다.
   * 한 프레임을 여러 번에 나눠 굴릴 때 마지막 걸음만 결과를 내면 된다. 건너뛴 걸음의 결과가
   * 필요해지면(마지막 걸음이 `null`이었다) `flush()`가 그 걸음의 결과를 그대로 만들어 준다.
   * 동작이 끝나는 걸음은 완료 콜백이 자세를 읽을 수 있으므로 `output: false`여도 결과를 낸다.
   */
  update(dt: number, options: PuppetStepOptions = {}): Float32Array | null {
    const frame = this.advance(dt, options, false);
    return frame && frame.mode === "vertices" ? frame.vertices : null;
  }

  /**
   * `update`와 같이 시간을 굴리되, 정점 대신 관절 행렬(palette)을 돌려준다. (GPU 스키닝)
   *
   * 재생 시각·흔들림·이벤트·완료·대기열은 `update`와 똑같이 흐른다. 다른 것은 마지막 단계뿐이라
   * 정점 셰이더가 `table`과 `palette`로 옮긴 정점은 `update`의 결과와 같다.
   * 한 Puppet에는 `update`와 `updateSkin` 중 하나만 쓴다. `output: false`는 `update`와 같고,
   * 건너뛴 결과는 `flushSkin()`이 만든다.
   */
  updateSkin(dt: number, options: PuppetStepOptions = {}): PuppetSkinFrame | null {
    return this.advance(dt, options, true);
  }

  /** `update(dt, { output: false })`로 건너뛴 마지막 걸음의 정점. 건너뛴 걸음이 없으면 null. */
  flush(): Float32Array | null {
    const frame = this.flushPending();
    return frame && frame.mode === "vertices" ? frame.vertices : null;
  }

  /** `updateSkin(dt, { output: false })`로 건너뛴 마지막 걸음의 결과. 건너뛴 걸음이 없으면 null. */
  flushSkin(): PuppetSkinFrame | null {
    return this.flushPending();
  }

  /**
   * `update`·`updateSkin`의 한 걸음.
   *
   * 결과를 만드는 일을 두 몫으로 나눈다 — 완료 콜백 전에 쓰는 몫(`writeBase`: 최종 행렬과 palette,
   * 표가 없으면 정점)과 그 뒤 블렌드를 섞는 몫(`writeRest`). 예전 순서가 그랬고, 콜백 안에서 블렌드로
   * 새 동작을 틀면 그 출발 자세가 바로 이 걸음의 palette이기 때문이다. 결과를 건너뛰는 걸음은 두 몫에
   * 필요한 입력만 `pending`에 남겨 두고, 나중에 꼭 필요할 때 같은 순서로 그대로 계산한다.
   */
  private advance(dt: number, options: PuppetStepOptions, gpu: boolean): PuppetSkinFrame | null {
    const mesh = this.project.mesh;
    const current = this.player.current;
    if (!mesh || !current?.playing) return null;

    const { bones } = this.project;
    const animation = current.animation;
    const modes = this.modesFor(animation);
    const deformModes = modes.modes;

    // 1) 애니메이션만 반영한 자세
    const wasPlaying = current.playing;
    const completedName = this.playingId;
    const deltas = this.player.update(dt, bones);
    const posed = computeSkinMatrices(bones, deltas, deformModes);
    // 2) 그 움직임을 입력 삼아 늦게 따라오는 흔들림을 더한다 (기획서 29)
    this.secondary.apply(bones, deltas, posed, dt, animation.secondary ?? 1);

    const completes = wasPlaying && !this.player.current?.playing && completedName !== null;
    const output = options.output !== false || completes;
    // 표를 만들 수 없는 캐릭터(한 정점에 관절이 너무 많다)는 끝까지 CPU로 계산한다.
    const table = gpu ? this.tableFor(mesh, modes) : null;
    const step: PendingStep = {
      deltas,
      deformModes,
      table,
      active: this.active,
      skin: null,
      lateVertices: false,
      mix: null,
    };

    // 3) 흔들림까지 반영한 최종 자세로 정점(또는 행렬)을 옮긴다
    if (output) {
      this.pending = null;
      this.writeBase(step);
    }
    if (table) this.paletteTable = table;
    this.lastOutput = table ? "palette" : "vertices";
    this.finishIfComplete(wasPlaying, completedName);

    const blend = this.blend;
    if (blend) {
      blend.elapsed += Math.max(0, dt);
      const ratio = Math.min(1, blend.elapsed / blend.duration);
      const from = blend.from;
      if (table && from.kind === "palette" && from.table === table && from.data.length === bones.length * SKIN_PALETTE_STRIDE) {
        // 고정 방식이 같으면 정점 계수가 같아, 정점을 섞는 것과 행렬을 섞는 것이 같은 결과다.
        if (ratio >= 1) this.blend = null;
        step.mix = { target: "palette", from: from.data, ratio };
      } else {
        // 고정 방식이 바뀌는 블렌드는 정점 계수가 달라 행렬끼리 섞을 수 없다. 그 짧은 구간만 CPU로 섞는다.
        if (table) {
          if (ratio >= 1) this.blend = null;
          step.active = this.active;
          step.lateVertices = true;
        }
        const fromVertices = this.vertexSource(from);
        blend.from = { kind: "vertices", data: fromVertices };
        step.mix = { target: "vertices", from: fromVertices, ratio };
        if (!table && ratio >= 1) this.blend = null;
        // 섞은 정점을 낸 프레임이므로 다음 블렌드는 이 정점에서 출발한다.
        this.lastOutput = "vertices";
      }
    }

    if (!output) {
      this.pending = step;
      return null;
    }
    this.writeRest(step);
    return this.frameOf(step);
  }

  /** 건너뛴 걸음이 남아 있으면 그 결과를 지금 만든다. */
  private flushPending(): PuppetSkinFrame | null {
    const step = this.pending;
    if (!step) return null;
    this.pending = null;
    this.writeBase(step);
    this.writeRest(step);
    return this.frameOf(step);
  }

  private writeBase(step: PendingStep): void {
    const mesh = this.project.mesh!;
    const { bones } = this.project;
    const skin = computeSkinMatrices(bones, step.deltas, step.deformModes);
    step.skin = skin;
    if (step.table) {
      this.palette = writeSkinPalette(bones, skin, this.palette ?? undefined);
      return;
    }
    if (!this.buffer || this.buffer.length !== mesh.vertices.length) {
      this.buffer = new Float32Array(mesh.vertices.length);
    }
    skinVertices(mesh, skin, this.buffer, step.deformModes, step.active);
  }

  private writeRest(step: PendingStep): void {
    const mesh = this.project.mesh!;
    if (step.lateVertices) {
      if (!this.buffer || this.buffer.length !== mesh.vertices.length) {
        this.buffer = new Float32Array(mesh.vertices.length);
      }
      skinVertices(mesh, step.skin!, this.buffer, step.deformModes, step.active);
    }
    const mix = step.mix;
    if (!mix) return;
    const { from, ratio } = mix;
    if (mix.target === "palette") {
      const palette = this.palette!;
      for (let i = 0; i < palette.length; i += 1) {
        palette[i] = from[i]! * (1 - ratio) + palette[i]! * ratio;
      }
      return;
    }
    const result = this.buffer!;
    for (let i = 0; i < result.length; i += 1) {
      result[i] = (from[i] ?? result[i]!) * (1 - ratio) + result[i]! * ratio;
    }
  }

  private frameOf(step: PendingStep): PuppetSkinFrame {
    if (step.table && !step.lateVertices) return { mode: "palette", table: step.table, palette: this.palette! };
    return { mode: "vertices", vertices: this.buffer! };
  }

  /**
   * 고정 방식 표와 그 표로 구운 정점 계수를 애니메이션마다 기억한다.
   *
   * 예전에는 매 걸음 `deformModesFor`가 Map을, `deformKey`가 문자열을 새로 만들었다. 값은 Bone의
   * 고정 방식과 애니메이션 덮어쓰기에서만 나오므로, 그 둘이 그대로인 동안 같은 것을 다시 쓴다.
   */
  private modesFor(animation: PuppetAnimation | undefined): ModesEntry {
    const { bones } = this.project;
    const cached = this.modesCache.get(animation ?? null);
    if (cached && modesEntryValid(cached, bones, animation)) return cached;
    const entry: ModesEntry = {
      bones,
      ids: bones.map((bone) => bone.id),
      deforms: bones.map((bone) => bone.deform),
      overrides: animation?.deform,
      modes: deformModesFor(bones, animation),
      weights: null,
      table: null,
    };
    this.modesCache.set(animation ?? null, entry);
    return entry;
  }

  private tableFor(mesh: PuppetMesh, modes: ModesEntry): SkinTable | null {
    if (modes.weights !== mesh.weights) {
      modes.table = skinTableFor(mesh, this.project.bones, modes.modes);
      modes.weights = mesh.weights;
    }
    return modes.table;
  }

  /** 지금 재생 중인 고정 방식의 정점 계수. GPU에 미리 올려 둘 때 쓴다. 만들 수 없으면 null. */
  skinTable(name?: string): SkinTable | null {
    const mesh = this.project.mesh;
    if (!mesh) return null;
    const animation = name ? this.project.animations[name] : this.player.current?.animation;
    return skinTableFor(mesh, this.project.bones, deformModesFor(this.project.bones, animation));
  }

  /** AnimationPlayer의 실제 상태 변화를 완료 신호로 사용해 holdMs 타이머 충돌을 없앤다. */
  private finishIfComplete(wasPlaying: boolean, completedName: string | null): void {
    if (wasPlaying && !this.player.current?.playing && completedName) {
      for (const listener of this.completeListeners) listener(completedName);
      const queued = this.queued;
      this.queued = null;
      if (queued && this.hasAnimation(queued.name)) {
        this.play(queued.name, { transition: queued.transition, transitionDuration: queued.duration });
      }
    }
  }

  /** 블렌드 출발 자세를 뜬다. 마지막 결과가 행렬이면 행렬을, 정점이면 정점을 복사한다. */
  private snapshot(): BlendSource | null {
    // 건너뛴 걸음이 있으면 그 걸음이 냈을 자세에서 출발해야 한다.
    if (this.pending) this.flushPending();
    if (this.lastOutput === "palette" && this.palette && this.paletteTable) {
      return { kind: "palette", data: this.palette.slice(), table: this.paletteTable };
    }
    return this.buffer ? { kind: "vertices", data: this.buffer.slice() } : null;
  }

  private vertexSource(from: BlendSource): Float32Array {
    if (from.kind === "vertices") return from.data;
    return applySkinTable(this.restVertices, from.table, from.data);
  }

  /**
   * 재생하지 않고 특정 시각의 정점만 구한다.
   * 스프라이트 시트를 굽거나 한 자세를 그대로 세워 둘 때 쓴다.
   */
  poseAt(name: string, time: number): Float32Array | null {
    const mesh = this.project.mesh;
    const animation: PuppetAnimation | undefined = this.project.animations[name];
    if (!mesh || !animation) return null;

    const { bones } = this.project;
    const deltas = evaluateAnimation(animation, bones, time, animation.strength ?? 1, animation.mirror === true);
    const deformModes = deformModesFor(bones, animation);
    const skin = computeSkinMatrices(bones, deltas, deformModes);
    return skinVertices(mesh, skin, undefined, deformModes, this.active);
  }
}

/** `update`·`updateSkin`에 주는 걸음 옵션. */
export interface PuppetStepOptions {
  /** false면 이번 걸음의 결과(정점·행렬)를 계산하지 않는다. 기본 true. */
  output?: boolean;
}

/** 결과를 내는 데 필요한 한 걸음의 입력. 건너뛴 걸음도 이것만 있으면 같은 결과를 만든다. */
interface PendingStep {
  deltas: Map<string, BoneDelta>;
  deformModes: ReadonlyMap<string, DeformMode>;
  table: SkinTable | null;
  active: Uint8Array | null;
  /** `writeBase`가 구한 최종 행렬. */
  skin: Map<string, Mat2D> | null;
  /** 행렬 표가 있는데 블렌드 때문에 정점까지 계산해야 하는 걸음. */
  lateVertices: boolean;
  mix: { target: "palette" | "vertices"; from: Float32Array; ratio: number } | null;
}

interface ModesEntry {
  bones: readonly PuppetProject["bones"][number][];
  ids: string[];
  deforms: DeformMode[];
  overrides: PuppetAnimation["deform"];
  modes: Map<string, DeformMode>;
  /** `table`을 구운 가중치 배열. 칠하기로 배열이 바뀌면 다시 굽는다. */
  weights: PuppetMesh["weights"] | null;
  table: SkinTable | null;
}

function modesEntryValid(
  entry: ModesEntry,
  bones: readonly PuppetProject["bones"][number][],
  animation: PuppetAnimation | undefined,
): boolean {
  if (entry.bones !== bones || entry.ids.length !== bones.length || entry.overrides !== animation?.deform) return false;
  for (let index = 0; index < bones.length; index += 1) {
    const bone = bones[index]!;
    if (entry.ids[index] !== bone.id || entry.deforms[index] !== bone.deform) return false;
  }
  return true;
}

/** 블렌드 출발 자세. 정점이거나, 그 자세를 만든 행렬과 정점 계수다. */
type BlendSource =
  | { kind: "vertices"; data: Float32Array }
  | { kind: "palette"; data: Float32Array; table: SkinTable };

/**
 * 정점 계수는 Mesh와 고정 방식에서만 나오므로 같은 묶음을 쓰는 Puppet끼리 나눠 쓴다.
 * 표가 같은 객체여야 렌더러가 GPU 버퍼도 한 벌만 올린다.
 */
const skinTables = new WeakMap<PuppetMesh["weights"], Map<string, SkinTable | null>>();

function skinTableFor(
  mesh: PuppetMesh,
  bones: readonly PuppetProject["bones"][number][],
  deformModes: ReadonlyMap<string, DeformMode>,
): SkinTable | null {
  let byKey = skinTables.get(mesh.weights);
  if (!byKey) {
    byKey = new Map();
    skinTables.set(mesh.weights, byKey);
  }
  const key = deformKey(bones, deformModes);
  if (byKey.has(key)) return byKey.get(key)!;
  const table = buildSkinTable(mesh, bones, deformModes);
  byKey.set(key, table);
  return table;
}

/** URL/바이트를 런타임 공통 텍스처로 정규화한다. */
async function externalTexture(options: PuppetLoadOptions, fallbackName: string): Promise<PuppetTexture | null> {
  const source = options.texture;
  if (!source) return null;
  if (typeof source === "object" && "name" in source && "data" in source && "type" in source) return source;
  const data = await toBytes(source);
  const name = options.textureName ?? (typeof source === "string"
    ? source.split(/[?#]/, 1)[0]!.split("/").pop() || fallbackName
    : fallbackName);
  return { name, data, type: mimeOf(name) };
}

async function toBytes(source: string | ArrayBuffer | Uint8Array): Promise<Uint8Array> {
  if (typeof source === "string") {
    const response = await fetch(source);
    if (!response.ok) {
      throw new PuppetLoadError(`불러오지 못했습니다 (${response.status}): ${source}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }
  return source instanceof Uint8Array ? source : new Uint8Array(source);
}

function readProject(bytes: Uint8Array): PuppetProject {
  const text = new TextDecoder().decode(bytes);
  try {
    return parseProject(JSON.parse(text));
  } catch (error) {
    throw new PuppetLoadError(
      error instanceof Error ? error.message : "Puppet JSON을 읽지 못했습니다.",
    );
  }
}

function mimeOf(name: string): string {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (ext === "webp") return "image/webp";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  return "image/png";
}
