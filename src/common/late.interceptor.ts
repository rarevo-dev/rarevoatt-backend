import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { map } from 'rxjs';

/** A finished day that counts as Present is not late: the late time was made up (or an admin set the day Present). */
export const lateSettled = (r: { status?: string; checkOut?: unknown }) => r.status === 'PRESENT' && !!r.checkOut;

/**
 * Takes the late time out of every attendance record in a response once the full day is worked, so no screen of any
 * app version shows it. While a day (or its additional hours) is still running, `day.lateCovered` next to the record
 * decides. The database keeps the late minutes: they are needed when the day is counted again.
 */
export function hideSettledLate(x: any, covered = false): any {
  if (Array.isArray(x)) { for (const v of x) hideSettledLate(v); return x; }
  if (!x || typeof x !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(x))) return x;
  if (x.lateMinutes > 0 && 'status' in x && (covered || lateSettled(x))) {
    x.lateMinutes = 0;
    if (x.status === 'LATE') x.status = 'PRESENT';
  }
  for (const k of Object.keys(x)) hideSettledLate(x[k], k === 'record' && !!x.day?.lateCovered);
  return x;
}

@Injectable()
export class LateInterceptor implements NestInterceptor {
  intercept(_: ExecutionContext, next: CallHandler) { return next.handle().pipe(map(body => hideSettledLate(body))); }
}
