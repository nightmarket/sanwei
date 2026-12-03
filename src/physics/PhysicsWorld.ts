import { Box3, type Plane, Quaternion, Vector3 } from "three";
import { PhysicsBody, type PhysicsBodyOptions } from "./PhysicsBody";

export type PhysicsWorldOptions = {
  /** World-space walls the body colliders bounce inside. Omit for an unbounded world. */
  bounds?: Box3;
  /**
   * Arbitrary walls as inward-facing planes (positive signed distance =
   * inside). Use for perspective-exact viewport bounces: pass the camera's
   * frustum side planes and bodies reflect exactly when their silhouette
   * reaches the screen edge, at any depth. Checked in addition to `bounds`.
   */
  planes?: Plane[];
  /**
   * Constrain motion to the xy plane. Drift, plane push-out, and pair
   * separation never change z; plane normals are projected into xy so a
   * perspective frustum still produces exact screen-edge bounces without
   * injecting z velocity. Rotation is unaffected.
   */
  lockZ?: boolean;
  /**
   * With `lockZ`, body-body contacts compare silhouettes as seen from here (a
   * perspective camera's position, in front of z = 0) rather than straight down
   * z: each body is projected toward it onto z = 0, so parts nearer the camera
   * reach further out, and bodies touch where they appear to touch.
   */
  eye?: Vector3;
  /**
   * Most passes per step of body-body separation, each followed by the walls
   * again, so a body pushed into a wall or a third body is pushed back out.
   * Passes stop as soon as one finds no contact.
   */
  iterations?: number;
  /** Step clamp in seconds — prevents tunneling after tab-away / focus delta spikes. */
  maxDelta?: number;
  /** Fired once per body per step when it reflects off a wall (box or plane). */
  onWallBounce?: (body: PhysicsBody) => void;
  /** Fired for each resolved body-body contact. */
  onBodyCollision?: (a: PhysicsBody, b: PhysicsBody) => void;
};

const DEFAULT_MAX_DELTA = 1 / 30;
const DEFAULT_ITERATIONS = 4;
const AXES_3D = ["x", "y", "z"] as const;
const AXES_2D = ["x", "y"] as const;
const PLANE_XY_EPSILON = 1e-4;

const _quat = new Quaternion();
const _axis = new Vector3();
/** The deepest overlap `overlap2D` found: its depth and unit normal from the first hull toward the second. */
const _contact = { depth: 0, nx: 0, ny: 0 };

/** Scratch arrays reused by `buildConvexHull2D` so body-body SAT produces zero per-frame allocations. */
const _sorted: number[] = [];
const _unique: number[] = [];
const _lower: number[] = [];
const _upper: number[] = [];
let _sortPoints: Float32Array = new Float32Array(0);
const comparePointXY = (a: number, b: number) =>
  _sortPoints[a * 3]! - _sortPoints[b * 3]! || _sortPoints[a * 3 + 1]! - _sortPoints[b * 3 + 1]!;

function cross2D(points: Float32Array, origin: number, a: number, b: number) {
  const ox = points[origin * 3]!;
  const oy = points[origin * 3 + 1]!;
  return (points[a * 3]! - ox) * (points[b * 3 + 1]! - oy) - (points[a * 3 + 1]! - oy) * (points[b * 3]! - ox);
}

function buildConvexHull2D(points: Float32Array, out: number[]): number[] {
  const count = points.length / 3;
  _sorted.length = count;
  for (let i = 0; i < count; i++) _sorted[i] = i;
  _sortPoints = points;
  _sorted.sort(comparePointXY);

  _unique.length = 0;
  for (let i = 0; i < count; i++) {
    const index = _sorted[i]!;
    const uLen = _unique.length;
    if (uLen > 0) {
      const previous = _unique[uLen - 1]!;
      if (points[previous * 3] === points[index * 3] && points[previous * 3 + 1] === points[index * 3 + 1]) {
        continue;
      }
    }
    _unique.push(index);
  }
  const uLen = _unique.length;
  out.length = 0;
  if (uLen <= 2) {
    for (let i = 0; i < uLen; i++) out.push(_unique[i]!);
    return out;
  }

  _lower.length = 0;
  for (let i = 0; i < uLen; i++) {
    const index = _unique[i]!;
    while (_lower.length >= 2 && cross2D(points, _lower[_lower.length - 2]!, _lower[_lower.length - 1]!, index) <= 0) {
      _lower.pop();
    }
    _lower.push(index);
  }

  _upper.length = 0;
  for (let i = uLen - 1; i >= 0; i--) {
    const index = _unique[i]!;
    while (_upper.length >= 2 && cross2D(points, _upper[_upper.length - 2]!, _upper[_upper.length - 1]!, index) <= 0) {
      _upper.pop();
    }
    _upper.push(index);
  }

  for (let i = 0; i < _lower.length - 1; i++) out.push(_lower[i]!);
  for (let i = 0; i < _upper.length - 1; i++) out.push(_upper[i]!);
  return out;
}

/** Narrows `_contact` to the shallowest overlap along `axisHull`'s edge normals; false when one of them
 * separates the hulls. */
function testAxes(
  axisHull: number[],
  axisPoints: Float32Array,
  hullA: number[],
  pointsA: Float32Array,
  hullB: number[],
  pointsB: Float32Array
) {
  const axisLen = axisHull.length;
  const lenA = hullA.length;
  const lenB = hullB.length;
  for (let i = 0; i < axisLen; i++) {
    const current = axisHull[i]!;
    const next = axisHull[i + 1 < axisLen ? i + 1 : 0]!;
    const edgeX = axisPoints[next * 3]! - axisPoints[current * 3]!;
    const edgeY = axisPoints[next * 3 + 1]! - axisPoints[current * 3 + 1]!;
    const axisLength = Math.sqrt(edgeX * edgeX + edgeY * edgeY);
    if (axisLength === 0) continue;

    let axisX = -edgeY / axisLength;
    let axisY = edgeX / axisLength;
    let minA = Number.POSITIVE_INFINITY;
    let maxA = Number.NEGATIVE_INFINITY;
    let minB = Number.POSITIVE_INFINITY;
    let maxB = Number.NEGATIVE_INFINITY;

    for (let k = 0; k < lenA; k++) {
      const index = hullA[k]!;
      const projection = pointsA[index * 3]! * axisX + pointsA[index * 3 + 1]! * axisY;
      if (projection < minA) minA = projection;
      if (projection > maxA) maxA = projection;
    }
    for (let k = 0; k < lenB; k++) {
      const index = hullB[k]!;
      const projection = pointsB[index * 3]! * axisX + pointsB[index * 3 + 1]! * axisY;
      if (projection < minB) minB = projection;
      if (projection > maxB) maxB = projection;
    }

    if (maxA <= minB || maxB <= minA) return false;

    const positiveDepth = maxA - minB;
    const negativeDepth = maxB - minA;
    let depth = positiveDepth;
    if (negativeDepth < positiveDepth) {
      axisX = -axisX;
      axisY = -axisY;
      depth = negativeDepth;
    }

    if (depth < _contact.depth) {
      _contact.depth = depth;
      _contact.nx = axisX;
      _contact.ny = axisY;
    }
  }
  return true;
}

/** `world` (xyz triplets) projected toward `eye` onto z = 0 into `view` (z kept), bounded in `box`. */
function projectPoints(world: Float32Array, view: Float32Array, eye: Vector3, box: Box3) {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < world.length; i += 3) {
    const z = world[i + 2]!;
    const scale = eye.z / (eye.z - z);
    const x = eye.x + (world[i]! - eye.x) * scale;
    const y = eye.y + (world[i + 1]! - eye.y) * scale;
    view[i] = x;
    view[i + 1] = y;
    view[i + 2] = z;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  box.min.set(minX, minY, 0);
  box.max.set(maxX, maxY, 0);
}

/** A pooled `Float32Array` of `length` at `index`, grown as needed. */
function pooled(pool: Float32Array[], index: number, length: number) {
  let array = pool[index];
  if (!array || array.length !== length) {
    array = new Float32Array(length);
    pool[index] = array;
  }
  return array;
}

/** A pooled `Box3` at `index`. */
function pooledBox(pool: Box3[], index: number) {
  let box = pool[index];
  if (!box) {
    box = new Box3();
    pool[index] = box;
  }
  return box;
}

const boxesOverlapXY = (a: Box3, b: Box3) =>
  a.max.x > b.min.x && b.max.x > a.min.x && a.max.y > b.min.y && b.max.y > a.min.y;

/** Separating-axis test of two projected convex hulls; on overlap, `_contact` holds the minimum
 * translation. */
function overlap2D(hullA: number[], pointsA: Float32Array, hullB: number[], pointsB: Float32Array) {
  _contact.depth = Number.POSITIVE_INFINITY;
  return (
    testAxes(hullA, pointsA, hullA, pointsA, hullB, pointsB) && testAxes(hullB, pointsB, hullA, pointsA, hullB, pointsB)
  );
}

/**
 * Light kinematic physics for floating showpiece objects: drift + spin
 * integration, exact vertex-set wall bounces, and O(n²) equal-mass body
 * collisions. Locked-z pairs run projected SAT between each body's convex pieces
 * (its hull, or the `parts` it was given) after an AABB broadphase, resolving the
 * deepest overlap, seen from `eye` when given; unrestricted 3D pairs use AABB
 * resolution. Not for stacks or joints.
 */
export class PhysicsWorld {
  bodies: PhysicsBody[] = [];
  bounds: Box3 | null;
  planes: Plane[] | null;
  lockZ: boolean;
  /** See `PhysicsWorldOptions.eye`. Held by reference, so a camera's position follows the camera. */
  eye: Vector3 | null;

  private iterations: number;
  private maxDelta: number;
  private onWallBounce?: (body: PhysicsBody) => void;
  private onBodyCollision?: (a: PhysicsBody, b: PhysicsBody) => void;

  constructor({
    bounds,
    planes,
    lockZ = false,
    eye,
    iterations = DEFAULT_ITERATIONS,
    maxDelta = DEFAULT_MAX_DELTA,
    onWallBounce,
    onBodyCollision,
  }: PhysicsWorldOptions = {}) {
    this.bounds = bounds ?? null;
    this.planes = planes ?? null;
    this.lockZ = lockZ;
    this.eye = eye ?? null;
    this.iterations = iterations;
    this.maxDelta = maxDelta;
    this.onWallBounce = onWallBounce;
    this.onBodyCollision = onBodyCollision;
  }

  add(options: PhysicsBodyOptions | PhysicsBody): PhysicsBody {
    const body = options instanceof PhysicsBody ? options : new PhysicsBody(options);
    this.bodies.push(body);
    return body;
  }

  remove(body: PhysicsBody) {
    const index = this.bodies.indexOf(body);
    if (index !== -1) this.bodies.splice(index, 1);
  }

  setBounds(bounds: Box3) {
    this.bounds = bounds;
  }

  setPlanes(planes: Plane[]) {
    this.planes = planes;
  }

  /** Advance the simulation. `delta` in seconds (e.g. `app.frame.delta`). */
  step(delta: number) {
    const dt = Math.min(delta, this.maxDelta);
    if (dt <= 0) return;

    for (const body of this.bodies) {
      if (this.lockZ) body.velocity.z = 0;

      // Integrate drift + spin.
      body.object.position.addScaledVector(body.velocity, dt);

      const spin = body.angularVelocity.length();
      if (spin > 0) {
        _axis.copy(body.angularVelocity).divideScalar(spin);
        _quat.setFromAxisAngle(_axis, spin * dt);
        body.object.quaternion.premultiply(_quat);
      }

      // Rotation changes the world silhouette, so the collider must refresh
      // before wall tests — a spinning body can hit a wall without moving.
      body.updateWorldAABB();
      this.resolveBoundaries(body);
    }

    for (let i = 0; i < this.iterations && this.resolveBodyPairs(); i++) {
      for (const body of this.bodies) this.resolveBoundaries(body);
    }
  }

  private resolveBoundaries(body: PhysicsBody) {
    let bounced = false;
    if (this.bounds) bounced = this.resolveWalls(body) || bounced;
    if (this.planes) bounced = this.resolvePlanes(body) || bounced;
    if (bounced) this.onWallBounce?.(body);
  }

  /** Reflect velocity and clamp position back inside — a large step can't leave a body stuck outside. */
  private resolveWalls(body: PhysicsBody): boolean {
    const bounds = this.bounds!;
    let bounced = false;
    const axes = this.lockZ ? AXES_2D : AXES_3D;

    for (const axis of axes) {
      const minOverlap = bounds.min[axis] - body.worldAABB.min[axis];
      if (minOverlap > 0) {
        body.translate(axis === "x" ? minOverlap : 0, axis === "y" ? minOverlap : 0, axis === "z" ? minOverlap : 0);
        if (body.velocity[axis] < 0) {
          body.velocity[axis] = -body.velocity[axis] * body.restitution;
          bounced = true;
        }
        continue;
      }

      const maxOverlap = body.worldAABB.max[axis] - bounds.max[axis];
      if (maxOverlap > 0) {
        body.translate(axis === "x" ? -maxOverlap : 0, axis === "y" ? -maxOverlap : 0, axis === "z" ? -maxOverlap : 0);
        if (body.velocity[axis] > 0) {
          body.velocity[axis] = -body.velocity[axis] * body.restitution;
          bounced = true;
        }
      }
    }

    return bounced;
  }

  /**
   * Exact plane walls: find the body's deepest vertex behind each plane, push
   * the body back inside along the plane normal, and mirror the velocity
   * component into the plane (elastic reflection scaled by restitution).
   *
   * With `lockZ`, the normal is projected into xy so a perspective frustum
   * still produces exact screen-edge contact without injecting z motion.
   */
  private resolvePlanes(body: PhysicsBody): boolean {
    const points = body.worldPoints;
    if (points.length === 0) return false;

    let bounced = false;

    for (const plane of this.planes!) {
      const { x: nx, y: ny, z: nz } = plane.normal;
      const { constant } = plane;

      let minDistance = Number.POSITIVE_INFINITY;
      for (let i = 0; i < points.length; i += 3) {
        const distance = nx * points[i]! + ny * points[i + 1]! + nz * points[i + 2]! + constant;
        if (distance < minDistance) minDistance = distance;
      }
      if (minDistance >= 0) continue;

      if (this.lockZ) {
        const xyLength = Math.sqrt(nx * nx + ny * ny);
        if (xyLength < PLANE_XY_EPSILON) continue;
        // Depth along the projected normal that restores plane contact: (n · n2d) = xyLength.
        const depth = -minDistance / xyLength;
        const n2x = nx / xyLength;
        const n2y = ny / xyLength;
        body.translate(n2x * depth, n2y * depth, 0);

        const approaching = body.velocity.x * n2x + body.velocity.y * n2y;
        if (approaching < 0) {
          const impulse = (1 + body.restitution) * approaching;
          body.velocity.x -= impulse * n2x;
          body.velocity.y -= impulse * n2y;
          bounced = true;
        }
        continue;
      }

      body.translate(-minDistance * nx, -minDistance * ny, -minDistance * nz);

      const approaching = body.velocity.x * nx + body.velocity.y * ny + body.velocity.z * nz;
      if (approaching < 0) {
        const impulse = (1 + body.restitution) * approaching;
        body.velocity.x -= impulse * nx;
        body.velocity.y -= impulse * ny;
        body.velocity.z -= impulse * nz;
        bounced = true;
      }
    }

    return bounced;
  }

  private viewPoints: Float32Array[] = [];
  private viewBounds: Box3[] = [];

  /** Equal-mass elastic response along the minimum-penetration axis, once per overlapping pair; whether
   * any pair overlapped. */
  private resolveBodyPairs() {
    const { bodies } = this;
    const eye = this.lockZ ? this.eye : null;
    if (eye) {
      for (let i = 0; i < bodies.length; i++) {
        const { worldPoints } = bodies[i]!;
        projectPoints(worldPoints, pooled(this.viewPoints, i, worldPoints.length), eye, pooledBox(this.viewBounds, i));
      }
    }
    let resolved = false;

    for (let i = 0; i < bodies.length; i++) {
      for (let j = i + 1; j < bodies.length; j++) {
        const a = bodies[i]!;
        const b = bodies[j]!;
        const flat = this.lockZ && a.worldPoints.length > 0 && b.worldPoints.length > 0;
        const overlapping =
          flat && eye
            ? boxesOverlapXY(this.viewBounds[i]!, this.viewBounds[j]!)
            : a.worldAABB.intersectsBox(b.worldAABB);
        if (!overlapping) continue;

        if (flat) {
          resolved = this.resolveBodyPair2D(a, b, eye) || resolved;
          continue;
        }

        // Overlap per axis; separate along the smallest. Skip z when locked
        // so a pair never reflects off an invisible depth wall.
        const axes = this.lockZ ? AXES_2D : AXES_3D;
        let separationAxis: (typeof axes)[number] = "x";
        let minOverlap = Number.POSITIVE_INFINITY;
        for (const axis of axes) {
          const overlap =
            Math.min(a.worldAABB.max[axis], b.worldAABB.max[axis]) -
            Math.max(a.worldAABB.min[axis], b.worldAABB.min[axis]);
          if (overlap < minOverlap) {
            minOverlap = overlap;
            separationAxis = axis;
          }
        }
        if (minOverlap <= 0) continue;
        resolved = true;

        const aCenter = (a.worldAABB.min[separationAxis] + a.worldAABB.max[separationAxis]) / 2;
        const bCenter = (b.worldAABB.min[separationAxis] + b.worldAABB.max[separationAxis]) / 2;
        const direction = aCenter <= bCenter ? -1 : 1; // pushes `a` this way
        const push = (direction * minOverlap) / 2;

        a.translate(
          separationAxis === "x" ? push : 0,
          separationAxis === "y" ? push : 0,
          separationAxis === "z" ? push : 0
        );
        b.translate(
          separationAxis === "x" ? -push : 0,
          separationAxis === "y" ? -push : 0,
          separationAxis === "z" ? -push : 0
        );

        // Swap axis velocities only when the pair is approaching, so a
        // just-resolved contact can't re-trigger while they separate.
        const relativeVelocity = a.velocity[separationAxis] - b.velocity[separationAxis];
        const approaching = relativeVelocity * direction < 0;
        if (approaching) {
          const restitution = (a.restitution + b.restitution) / 2;
          const aVel = a.velocity[separationAxis];
          a.velocity[separationAxis] = b.velocity[separationAxis] * restitution;
          b.velocity[separationAxis] = aVel * restitution;
          this.onBodyCollision?.(a, b);
        }
      }
    }
    return resolved;
  }

  private hullPoolA: number[][] = [];
  private hullPoolB: number[][] = [];
  private hullBuiltA: boolean[] = [];
  private hullBuiltB: boolean[] = [];
  private viewPartsA: Float32Array[] = [];
  private viewPartsB: Float32Array[] = [];
  private viewPartBoundsA: Box3[] = [];
  private viewPartBoundsB: Box3[] = [];

  /** Separates the deepest overlap between the pair's pieces, seen from `eye` when given; whether they
   * overlapped. */
  private resolveBodyPair2D(a: PhysicsBody, b: PhysicsBody, eye: Vector3 | null) {
    a.ensureWorldParts();
    b.ensureWorldParts();
    // Each piece's projected hull is built at most once per pair, reusing pooled arrays.
    const lenA = a.worldParts.length;
    const lenB = b.worldParts.length;
    for (let i = 0; i < lenA; i++) this.hullBuiltA[i] = false;
    for (let j = 0; j < lenB; j++) this.hullBuiltB[j] = false;
    if (eye) {
      for (let i = 0; i < lenA; i++) {
        const part = a.worldParts[i]!;
        projectPoints(part, pooled(this.viewPartsA, i, part.length), eye, pooledBox(this.viewPartBoundsA, i));
      }
      for (let j = 0; j < lenB; j++) {
        const part = b.worldParts[j]!;
        projectPoints(part, pooled(this.viewPartsB, j, part.length), eye, pooledBox(this.viewPartBoundsB, j));
      }
    }
    const partsA = eye ? this.viewPartsA : a.worldParts;
    const partsB = eye ? this.viewPartsB : b.worldParts;
    const partBoundsA = eye ? this.viewPartBoundsA : a.worldPartBounds;
    const partBoundsB = eye ? this.viewPartBoundsB : b.worldPartBounds;
    let minDepth = 0;
    let nx = 0;
    let ny = 0;

    for (let i = 0; i < lenA; i++) {
      const boundsA = partBoundsA[i]!;
      for (let j = 0; j < lenB; j++) {
        if (!boxesOverlapXY(boundsA, partBoundsB[j]!)) continue;
        const pointsA = partsA[i]!;
        const pointsB = partsB[j]!;
        let hullA = this.hullPoolA[i];
        if (!hullA) {
          hullA = [];
          this.hullPoolA[i] = hullA;
        }
        if (!this.hullBuiltA[i]) {
          buildConvexHull2D(pointsA, hullA);
          this.hullBuiltA[i] = true;
        }
        let hullB = this.hullPoolB[j];
        if (!hullB) {
          hullB = [];
          this.hullPoolB[j] = hullB;
        }
        if (!this.hullBuiltB[j]) {
          buildConvexHull2D(pointsB, hullB);
          this.hullBuiltB[j] = true;
        }
        if (hullA.length < 2 || hullB.length < 2) continue;
        if (overlap2D(hullA, pointsA, hullB, pointsB) && _contact.depth > minDepth) {
          minDepth = _contact.depth;
          nx = _contact.nx;
          ny = _contact.ny;
        }
      }
    }
    if (minDepth === 0) return false;

    // A seen overlap shrinks back to world units at each body's depth.
    const pushA = (eye ? (eye.z - a.object.position.z) / eye.z : 1) * (minDepth / 2);
    const pushB = (eye ? (eye.z - b.object.position.z) / eye.z : 1) * (minDepth / 2);
    a.translate(-nx * pushA, -ny * pushA, 0);
    b.translate(nx * pushB, ny * pushB, 0);

    const relativeSpeed = (a.velocity.x - b.velocity.x) * nx + (a.velocity.y - b.velocity.y) * ny;
    if (relativeSpeed <= 0) return true;

    const restitution = (a.restitution + b.restitution) / 2;
    const impulse = ((1 + restitution) * relativeSpeed) / 2;
    a.velocity.x -= impulse * nx;
    a.velocity.y -= impulse * ny;
    b.velocity.x += impulse * nx;
    b.velocity.y += impulse * ny;
    this.onBodyCollision?.(a, b);
    return true;
  }
}
