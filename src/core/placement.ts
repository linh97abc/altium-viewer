import { Euler, MathUtils, Matrix4, Quaternion, Vector3 } from 'three'
import type { Body3d } from './board3d.ts'

const rad = MathUtils.degToRad

/** Matrix that places a STEP model (millimetres) on the board. */
export function modelMatrix(body: Body3d, thickness: number): Matrix4 {
  // Altium turns the model about X, then Y, then Z, lifts it, then turns it on the board.
  const model = new Matrix4().makeRotationFromEuler(new Euler(rad(body.rotX), rad(body.rotY), rad(body.rotZ), 'ZYX'))
  const lift = new Matrix4().makeTranslation(0, 0, body.z)
  const turn = new Matrix4().makeRotationZ(rad(body.rotation))
  const placed = new Matrix4().multiply(turn).multiply(lift).multiply(model)
  if (body.bottom) {
    placed.premultiply(new Matrix4().makeRotationFromQuaternion(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI)))
  }
  return placed.premultiply(new Matrix4().makeTranslation(body.x, body.y, body.bottom ? -thickness : 0))
}
