import { describe, expect, it } from 'vitest';
import { zoneFor } from '../packages/messaging/src/phone.js';

/**
 * Whose nine o'clock it is.
 *
 * Every contact was kept as New York's, so "no texts before 8 am their time"
 * let one go to California at five in the morning.
 */
describe('the time zone of a number', () => {
  it('is its area code’s', () => {
    const zones: Record<string, string> = {
      '(415) 555-0100': 'America/Los_Angeles', '+12145550101': 'America/Chicago', '1-303-555-0100': 'America/Denver',
      '6025550100': 'America/Phoenix', '808 555 0100': 'Pacific/Honolulu', '907-555-0100': 'America/Anchorage',
      '2125550100': 'America/New_York', '3055550100': 'America/New_York',
    };
    for (const [phone, zone] of Object.entries(zones)) expect([phone, zoneFor(phone)]).toEqual([phone, zone]);
  });

  it('is where most of its people are, when a code covers two', () => {
    // Chattanooga, Bowling Green, Gary, Pensacola, Boise, Sioux Falls, Fargo.
    expect(['423', '270', '219', '850', '208', '605', '701'].map((c) => zoneFor(`${c}5550100`))).toEqual([
      'America/New_York', 'America/Chicago', 'America/Chicago', 'America/Chicago', 'America/Boise', 'America/Chicago', 'America/Chicago',
    ]);
  });

  it('is unknown without a US number, so nothing is guessed over what is on file', () => {
    expect(['+923001234567', '+442079460000', 'aaa', '', null].map(zoneFor)).toEqual([null, null, null, null, null]);
  });
});
