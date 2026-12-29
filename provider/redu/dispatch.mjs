import { Sandbox, APIError } from '@vercel/sandbox'
import { readConfig, readJob, dispatch, credential, ledger, vercelClient, safeError } from './pilot.mjs'

try {
  const config = readConfig(process.env)
  const job = readJob(process.env, config)
  const token = await credential(process.env.CREDENTIALS_DIRECTORY)
  await dispatch(config, job, ledger(process.env.STATE_DIRECTORY), vercelClient(config, token, { Sandbox, APIError }))
} catch (err) {
  // No raw SDK errors, URLs, response bodies, environment or bootstrap output.
  console.error(safeError(err))
  process.exitCode = 1
}
