/** Something the lead or the person can fix. Its message is shown as it is, without a stack trace. */
export class Problem extends Error {
  /** `isTemporary`: a check couldn't be made right now. It says nothing about the work itself. */
  constructor(message, { isTemporary = false } = {}) {
    super(message)
    this.name = 'Problem'
    this.isTemporary = isTemporary
  }
}
