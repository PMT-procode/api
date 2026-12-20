/** Error carrying an HTTP status for the global error handler. */
export function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}
