// Inert stand-in for three, used only when the real package is absent (offline checkout).
// Exposes exactly what src/backend/three-resources.js touches at module scope.
export const HalfFloatType = 1016
export const FloatType = 1015
export const UnsignedByteType = 1009

export class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z }
}
export class Sphere {
  constructor(center = new Vector3(), radius = 0) { this.center = center; this.radius = radius }
}
export class BufferAttribute {
  constructor(array, itemSize = 1) { this.array = array; this.itemSize = itemSize; this.count = Math.floor(array.length / itemSize) }
}
export class BufferGeometry {
  constructor() { this.attributes = {}; this.boundingSphere = null }
  setAttribute(name, attribute) { this.attributes[name] = attribute; return this }
  getAttribute(name) { return this.attributes[name] }
  // Real three dispatches 'dispose' here so the renderer frees the GPU buffers. No
  // counter: tests wrap the own instance and forward to this method, so the assertions
  // hold against the installed package too instead of only against this stub.
  dispose() {}
}
