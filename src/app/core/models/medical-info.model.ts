import { EmergencyInstruction } from './emergency-instruction.model';
import { Timestamp } from 'firebase/firestore';

export interface MedicalInfo {
  // Allergy information
  allergies: any[];

  allergyOnboardingCompleted: boolean;

  // Emergency instructions
  generalEmergencyInstruction?: string;

  allergyEmergencyInstructions?: EmergencyInstruction[];

  emergencyProfile?: EmergencyInstruction;

  emergencyMessage?: {
    instructions?: string;
  };

  // Buddy setup onboarding
  buddySetupOnboarding?: {
    skippedBuddySetup?: boolean;
    fallbackUsed?: boolean;
    skippedAt?: Timestamp;
    updatedAt?: Timestamp;
  };

  // Timestamps
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}