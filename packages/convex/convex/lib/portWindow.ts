// Cruise calls use local Lisbon times and finish on the day of arrival.
// Check the estimated end of each leg whenever the route duration is known.
type Window = { arrival: string; allAboard: string };
export const validTime = (time: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(time);

function minutes(time: string) {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

export function inPortWindow(call: Window | undefined, time: string, duration = 0) {
  return !call || (validTime(time) && time >= call.arrival && duration >= 0 &&
    minutes(time) + Math.ceil(duration) < minutes(call.allAboard));
}
