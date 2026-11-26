/** Application error rendered by the central error handler as {error:{code,message,details}}. */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message)
    this.name = 'AppError'
  }
}

export const badRequest = (message: string, details?: unknown, code = 'BAD_REQUEST') => new AppError(400, code, message, details)
export const unauthorized = (message = 'Authentication required', code = 'UNAUTHENTICATED', details?: unknown) => new AppError(401, code, message, details)
export const forbidden = (message = 'You do not have permission for this action', code = 'FORBIDDEN', details?: unknown) => new AppError(403, code, message, details)
export const notFound = (what = 'Resource', code = 'NOT_FOUND') => new AppError(404, code, `${what} not found`)
export const conflict = (message: string, code = 'CONFLICT', details?: unknown) => new AppError(409, code, message, details)
