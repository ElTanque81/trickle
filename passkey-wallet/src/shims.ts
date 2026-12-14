// Node globals some dependencies expect in the browser.
import { Buffer } from 'buffer'
export { Buffer }
export const process = { env: {}, browser: true, version: '', versions: {} }
