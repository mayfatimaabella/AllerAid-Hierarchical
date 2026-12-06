import { Timestamp } from 'firebase/firestore';

export interface EmergencyLocation {
  latitude: number;
  longitude: number;
  accuracy?: number;
  address?: string;
  timestamp?: Timestamp | Date;
}