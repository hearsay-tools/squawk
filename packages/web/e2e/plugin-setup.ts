import { expect } from 'vitest'
import { selectInstallation } from './installation'

const path = expect.getState().testPath
if (!path) throw new Error('Missing browser spec path')
selectInstallation(path)
