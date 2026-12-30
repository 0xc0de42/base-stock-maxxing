/** A defect outside the API's expected failure cases. Do not serialize the cause. */
export interface UnexpectedError {
  code: "UNEXPECTED";
  cause: unknown;
}
