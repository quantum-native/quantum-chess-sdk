import { EndingMeasurementMismatchError, EndingOutcomeImpossibleError } from "./core";
import type { QCRefusal } from "./types";

/** A refused call. Nothing changed. `code` says which refusal it was (QCRefusal). */
export class QCRefusalError extends Error {
  override readonly name = "QCRefusalError";
  constructor(readonly code: QCRefusal, message: string) {
    super(message);
  }
}

/** Whether `e` says a start's recorded ending measurement is one its position can't give. */
export function isRecordedEndingRefusal(e: unknown): e is Error {
  return e instanceof EndingMeasurementMismatchError || e instanceof EndingOutcomeImpossibleError;
}
