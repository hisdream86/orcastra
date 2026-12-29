import { readFile, rm, writeFile } from 'node:fs/promises'
import {
  slackIntakeLockPath,
  writeFileAtomic
} from '../../../shared/fork/slack-intake/slack-intake-files'
import { errorCode } from '../../../shared/fork/slack-intake/slack-intake-json'

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errorCode(error) === 'EPERM'
  }
}

/** One poller per profile: the process holding `fork-slack-intake.lock` polls; others stay idle. */
export class SlackIntakeLock {
  private lockHeld = false

  constructor(private readonly userDataPath: string) {}

  get held(): boolean {
    return this.lockHeld
  }

  async acquire(): Promise<boolean> {
    const file = slackIntakeLockPath(this.userDataPath)
    const mine = JSON.stringify({ pid: process.pid })
    try {
      await writeFile(file, mine, { flag: 'wx' })
      this.lockHeld = true
      return true
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        this.lockHeld = false
        return false
      }
    }
    let holder: number | null = null
    try {
      holder = Number(JSON.parse(await readFile(file, 'utf8')).pid) || null
    } catch {
      holder = null
    }
    if (holder === process.pid) {
      this.lockHeld = true
      return true
    }
    if (holder !== null && isAlive(holder)) {
      this.lockHeld = false
      return false
    }
    // A stale lock from a process that exited without releasing it.
    await writeFileAtomic(file, mine)
    this.lockHeld = true
    return true
  }

  async release(): Promise<void> {
    if (!this.lockHeld) {
      return
    }
    this.lockHeld = false
    const file = slackIntakeLockPath(this.userDataPath)
    try {
      if (Number(JSON.parse(await readFile(file, 'utf8')).pid) === process.pid) {
        await rm(file, { force: true })
      }
    } catch {
      // Already gone.
    }
  }
}
