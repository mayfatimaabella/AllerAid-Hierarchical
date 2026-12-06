    import { Injectable } from '@angular/core';
    import { initializeApp, getApp, getApps} from 'firebase/app';
    import { firebaseConfig } from './firebase.config';
    import { Firestore, getFirestore, collection,addDoc,updateDoc,doc,query,where,onSnapshot,Timestamp,getDoc,getDocs,setDoc} from 'firebase/firestore';
    import { BehaviorSubject, Observable } from 'rxjs';
    import { Capacitor } from '@capacitor/core';
    import { Geolocation, Position } from '@capacitor/geolocation';
    import { EmergencyNotificationService } from './emergency-notification.service';
    import { UserService } from './user.service';
    import { EmergencyAlert } from '../models/emergency-alert.model';
    import { MedicalInfo } from '../models/medical-info.model';
    import { EmergencyLocation } from '../models/emergency-location.model';
    import { EmergencyResponse } from '../models/emergency-response.model';
    import { EmergencyStatus, EmergencyStatusValues } from '../models/emergency-status.model';
    import { TextToSpeech } from '@capacitor-community/text-to-speech';
    import { runTransaction } from 'firebase/firestore';

    type EmergencyAlertWithId = EmergencyAlert & {
      id: string;
    };

    @Injectable({
      providedIn: 'root'
    })
    export class EmergencyService {
      private db: Firestore;

      private patientLocationWatchId: string | null = null;
      private responderLocationWatchId: string | null = null;

      private patientTrackingEmergencyId: string | null = null;

      private backgroundLocationWatchId: string | null = null;
      private cachedLocation: Position | null = null;
      private cachedLocationTimestamp: number | null = null;

      private userEmergencySubject = new BehaviorSubject<EmergencyAlert | null>(null);
      userEmergency$ = this.userEmergencySubject.asObservable();

      private emergencyResponseSubject = new BehaviorSubject<EmergencyResponse  | null>(null);
      emergencyResponse$ = this.emergencyResponseSubject.asObservable();
      
      private emergencySnapshotUnsubscribe: (() => void) | null = null;

      private etaSnapshotUnsubscribe: (() => void) | null = null;

      private lastGeocodeTime = new Map<string, number>();

      private readonly GEOCODE_DEBOUNCE_MS = 30_000;


      constructor(
        private emergencyNotificationService?: EmergencyNotificationService,
        private userService?: UserService
      ) {
        const app = getApps().length > 0
          ? getApp()
          : initializeApp(firebaseConfig);

        this.db = getFirestore(app);
      }

      getEmergencyInstruction(
        medicalProfile: MedicalInfo | null,
        fallback: string = ''
      ): string {

        const fromMessage =
          medicalProfile?.emergencyMessage?.instructions?.trim();

        const generalInstruction =
          medicalProfile?.generalEmergencyInstruction?.trim();

        return (
          fromMessage ||
          generalInstruction ||
          fallback.trim()
        );
      }
      

      /**
       * Send an emergency alert to the user's buddies with automatic notifications.
       */
      async sendEmergencyAlert(
        userId: string,
        userName: string,
        buddyIds: string[],
        allergies: string[] = [],
        instruction: string = '',
        locationData?: EmergencyLocation,
        initialBuddyResponses?: {
          [buddyId: string]: {
            status: 'sent' | 'responded' | 'cannot_respond';
            timestamp: Timestamp;
            name?: string;
          };
        }
      ): Promise<string> {
        
        const existing = await this.getUserEmergenciesByStatus(userId, ['active', 'responding']);
        if (existing.length > 0) {
          console.warn('An active emergency already exists. Returning existing ID.');
          return existing[0].id!;
        }

        try {
          console.log('Starting emergency alert process...');

          const isValidLocation =
            !!locationData &&
            Number.isFinite(locationData.latitude) &&
            Number.isFinite(locationData.longitude) &&
            locationData.latitude >= -90 &&
            locationData.latitude <= 90 &&
            locationData.longitude >= -180 &&
            locationData.longitude <= 180 &&
            !(locationData.latitude === 0 && locationData.longitude === 0);

          const location: EmergencyLocation | null = isValidLocation
            ? {
                latitude: locationData!.latitude,
                longitude: locationData!.longitude,
                accuracy: locationData!.accuracy
              }
            : null;


          if (!location) {
            console.warn('No valid location provided — emergency will be created without location.');
          }
          
        const userProfile = this.userService
          ? await this.userService.getCompleteEmergencyProfile(userId)
          : null;

        const medicalInfo: Partial<MedicalInfo> = userProfile?.medicalInfo ?? {};

        console.log('Emergency userProfile:', userProfile);
        console.log('Emergency medicalInfo:', medicalInfo);
        console.log('Saved allergies from profile:', medicalInfo.allergies);

        // Firestore stores allergies as objects, so convert them to readable strings.
        const savedAllergies: string[] = Array.isArray(medicalInfo.allergies)
          ? medicalInfo.allergies
              .filter((allergy: any) => allergy.checked !== false)
              .map((allergy: any) =>
                typeof allergy === 'string'
                  ? allergy
                  : allergy.label || allergy.value || allergy.name || ''
              )
              .filter((allergy: string) => allergy.trim().length > 0)
          : [];

        const savedInstruction =
          medicalInfo.generalEmergencyInstruction ||
          medicalInfo.emergencyMessage?.instructions?.trim() ||
          instruction;

        const emergencyData: EmergencyAlert = {
          userId,
          userName,
          timestamp: Timestamp.now(),
          location,
          allergies: allergies.length > 0 ? allergies : savedAllergies,
          instruction: instruction || savedInstruction,
          emergencyInstruction: instruction || savedInstruction,
          emergencyData: {
            name: userProfile?.fullName || userName,
            allergies: (allergies.length > 0 ? allergies : savedAllergies).join(', '),
            emergencyInstruction: instruction || savedInstruction
          },
          status: EmergencyStatusValues.ACTIVE,
          buddyIds,
          ...(initialBuddyResponses ? { buddyResponses: initialBuddyResponses } : {})
        };

          const docRef = await addDoc(collection(this.db, 'emergencies'), emergencyData);
          const emergencyId = docRef.id;
          emergencyData.id = emergencyId;

          console.log('Emergency alert created in Firestore:', emergencyId);

          if (location) {
            this.debouncedReverseGeocodeAndSave(emergencyId, location.latitude, location.longitude);
          }

          // Start continuous patient tracking.
          await this.startPatientLocationTracking(emergencyId);

          // Refresh initial location.
          await this.refreshEmergencyLocation(emergencyId);

          // Listen for buddy responses and emergency status changes.
          this.listenForResponses(emergencyId, userId);

          if (this.emergencyNotificationService && this.userService) {
            try {
              console.log('Sending emergency notifications to buddies...');
              const userProfile = await this.userService.getCompleteEmergencyProfile(userId);
              await this.emergencyNotificationService.sendEmergencyNotifications(
                emergencyData,
                userProfile
              );
              console.log('Emergency notifications sent successfully');
            } catch (notificationError) {
              console.error('Emergency notifications failed:', notificationError);
            }
          } else {
            console.log('Emergency notification service not available');
          }

          return emergencyId;
        } catch (error) {
          console.error('Error sending emergency alert:', error);
          throw error;
        }
      }

      /**
       * Get the current location.
       */
      async getCurrentLocation(): Promise<Position> {
        if (Capacitor.isNativePlatform()) {
          if (!Capacitor.isPluginAvailable('Geolocation')) {
            throw new Error('Geolocation is not available on this device');
          }

          const permission = await Geolocation.requestPermissions();

  if (permission.location !== 'granted') {
    throw new Error(
      'Location permission was denied. Please enable location access in your device settings.'
    );
  }

          console.log('Attempting to get current location...');

          try {
            const position = await Geolocation.getCurrentPosition({
              enableHighAccuracy: true,
              timeout: 30000,
              maximumAge: 300000
            });
            console.log('Got high accuracy location:', position);
            return position;
          } catch (highAccuracyError) {
            console.log('High accuracy failed, trying low accuracy...', highAccuracyError);
            try {
              const position = await Geolocation.getCurrentPosition({
                enableHighAccuracy: false,
                timeout: 15000,
                maximumAge: 600000
              });
              console.log('Got low accuracy location:', position);
              return position;
            } catch (lowAccuracyError) {
              console.error('Both location attempts failed:', lowAccuracyError);
              const errorMessage =
                lowAccuracyError instanceof Error ? lowAccuracyError.message : 'Unknown location error';
              throw new Error(`Could not obtain location: ${errorMessage}`);
            }
          }
        } else {
          return new Promise((resolve, reject) => {
            if (!navigator.geolocation) {
              reject(new Error('Geolocation is not supported by this browser'));
              return;
            }

            console.log('Attempting to get web location...');

            const toCapacitor = (p: GeolocationPosition): Position => ({
              coords: {
                latitude: p.coords.latitude,
                longitude: p.coords.longitude,
                accuracy: p.coords.accuracy,
                altitude: p.coords.altitude,
                altitudeAccuracy: p.coords.altitudeAccuracy,
                heading: p.coords.heading,
                speed: p.coords.speed
              },
              timestamp: p.timestamp
            });

            navigator.geolocation.getCurrentPosition(
              (position) => {
                console.log('Got high accuracy web location:', position);
                resolve(toCapacitor(position));
              },
              (error) => {
                console.log('High accuracy web location failed, trying low accuracy...', error);
                navigator.geolocation.getCurrentPosition(
                  (position) => {
                    console.log('Got low accuracy web location:', position);
                    resolve(toCapacitor(position));
                  },
                  (fallbackError) => {
                    console.error('Both web location attempts failed:', fallbackError);
                    reject(new Error(`Geolocation error: ${fallbackError.message}`));
                  },
                  { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 }
                );
              },
              { enableHighAccuracy: true, timeout: 30000, maximumAge: 300000 }
            );
          });
        }
      }

      /**
       * Check if geolocation permission is granted without showing prompts.
       */
      private checkGeolocationPermission(): Promise<boolean> {
        return new Promise((resolve) => {
          if (!navigator.geolocation) {
            resolve(false);
            return;
          }
          navigator.geolocation.getCurrentPosition(
            () => { resolve(true); },
            (error) => { resolve(error.code !== 1); },
            { timeout: 1000, maximumAge: Infinity }
          );
        });
      }

      /**
       * Start continuously tracking the patient's location and writing it to Firestore.
       */


  async startPatientLocationTracking(emergencyId: string): Promise<void> {

    // Prevent duplicate tracking for the same emergency.
    if (
      this.patientLocationWatchId !== null &&
      this.patientTrackingEmergencyId === emergencyId
    ) {
      console.log('Patient location tracking is already active.');
      return;
    }

    // Stop any previous watcher.
    await this.stopPatientLocationTracking();

    this.patientTrackingEmergencyId = emergencyId;

    // ANDROID / NATIVE TRACKING

    if (Capacitor.isNativePlatform()) {

      if (!Capacitor.isPluginAvailable('Geolocation')) {
        console.error('Geolocation is not available on this device');
        this.patientTrackingEmergencyId = null;
        return;
      }

      try {
        // Request permission before starting the watcher.
        const permission = await Geolocation.requestPermissions();

        if (permission.location !== 'granted') {
          console.warn('Patient location permission was denied.');
          this.patientTrackingEmergencyId = null;
          return;
        }

        const watchId = await Geolocation.watchPosition(
          {
            enableHighAccuracy: true,
            timeout: 10000,
            maximumAge: 5000
          },
          async (position) => {

            if (!position) return;

            // Ignore updates from an old or stopped session.
            if (this.patientTrackingEmergencyId !== emergencyId) {
              return;
            }

            try {
              const emergency = await this.getEmergencyById(emergencyId);

              // Check again after the asynchronous Firestore request.
              if (this.patientTrackingEmergencyId !== emergencyId) {
                return;
              }

              if (
                !emergency ||
                emergency.status === EmergencyStatusValues.RESOLVED
              ) {
                await this.stopPatientLocationTracking();
                return;
              }

              await this.updateEmergencyLocation(emergencyId, {
                latitude: position.coords.latitude,
                longitude: position.coords.longitude,
                accuracy: position.coords.accuracy
              });

              console.log(
                'Real-time patient location updated:',
                position.coords.latitude,
                position.coords.longitude
              );

            } catch (error) {
              console.error('Patient location callback failed:', error);
            }
          }
        );

        // If tracking stopped while the watcher was starting,
        // immediately clear the newly created watcher.
        if (this.patientTrackingEmergencyId !== emergencyId) {
          await Geolocation.clearWatch({ id: watchId });
          return;
        }

        this.patientLocationWatchId = watchId;

        console.log('Native patient location tracking started.');

      } catch (error) {
        console.error('Error starting patient location tracking:', error);

        if (this.patientTrackingEmergencyId === emergencyId) {
          this.patientTrackingEmergencyId = null;
        }
      }

  } else {

    // WEB / BROWSER TRACKING

    if (!navigator.geolocation) {
      console.error('Geolocation is not supported by this browser');
      this.patientTrackingEmergencyId = null;
      return;
    }

    const hasPermission = await this.checkGeolocationPermission();

    // Make sure tracking was not stopped while checking permission.
    if (this.patientTrackingEmergencyId !== emergencyId) {
      return;
    }

    if (!hasPermission) {
      console.warn('Geolocation permission denied.');
      this.patientTrackingEmergencyId = null;
      return;
    }

    const watchId = navigator.geolocation.watchPosition(
      async (position) => {

        if (this.patientTrackingEmergencyId !== emergencyId) {
          return;
        }

        try {
          const emergency = await this.getEmergencyById(emergencyId);

          if (this.patientTrackingEmergencyId !== emergencyId) {
            return;
          }

          if (
            !emergency ||
            emergency.status === EmergencyStatusValues.RESOLVED
          ) {
            await this.stopPatientLocationTracking();
            return;
          }

          const location: EmergencyLocation = {
            latitude: position.coords.latitude,
            longitude: position.coords.longitude,
            accuracy: position.coords.accuracy
          };

          await this.updateEmergencyLocation(emergencyId, location);

          console.log(
            'Real-time web patient location updated:',
            location.latitude,
            location.longitude
          );

        } catch (error) {
          console.error('Patient location update failed:', error);
        }
      },

      (error) => {
        console.error('Patient location watcher error:', error);

        if (error.code === 1) {
          console.warn('Location permission was denied.');
        }
      },

      {
        enableHighAccuracy: true,
        timeout: 30000,
        maximumAge: 5000
      }
    );

    // Check again in case tracking was stopped while initializing.
    if (this.patientTrackingEmergencyId !== emergencyId) {
      navigator.geolocation.clearWatch(watchId);
      return;
    }

    this.patientLocationWatchId = watchId.toString();

    console.log('Web patient location tracking started.');
  }
  }

  async stopPatientLocationTracking(): Promise<void> {

    // Invalidate pending callbacks first.
    this.patientTrackingEmergencyId = null;

    if (this.patientLocationWatchId !== null) {

      if (Capacitor.isNativePlatform()) {

        await Geolocation.clearWatch({
          id: this.patientLocationWatchId
        });

      } else {

        navigator.geolocation.clearWatch(
          Number(this.patientLocationWatchId)
        );

      }

      this.patientLocationWatchId = null;

      console.log('Patient location tracking stopped.');
    }
  }


      /** Stop responder location tracking only. */
  async stopResponderLocationTracking(): Promise<void> {

    if (this.responderLocationWatchId !== null) {

      if (Capacitor.isNativePlatform()) {

        await Geolocation.clearWatch({
          id: this.responderLocationWatchId
        });

      } else {

        navigator.geolocation.clearWatch(
          Number(this.responderLocationWatchId)
        );

      }

      this.responderLocationWatchId = null;

      console.log('Responder location tracking stopped.');
    }
  }

      /** Stop all location tracking (patient + responder). */
      async stopLocationTracking(): Promise<void> {
        await this.stopPatientLocationTracking();
        await this.stopResponderLocationTracking();
      }

      /**
       * Cache the user's last known location.
       */
      async startBackgroundLocationTracking(): Promise<void> {
        const CACHE_TTL_MS = 5 * 60 * 1000;
        const now = Date.now();

        const cacheIsStale =
          !this.cachedLocationTimestamp ||
          now - this.cachedLocationTimestamp > CACHE_TTL_MS;

        if (!cacheIsStale) {
          console.log('Cached location is still fresh — skipping refresh.');
          return;
        }

        try {
          const position = await this.getCurrentLocation();
          this.cachedLocation = position;
          this.cachedLocationTimestamp = Date.now();
          console.log(
            'Location cached for emergency use:',
            position.coords.latitude,
            position.coords.longitude
          );
        } catch (error) {
          console.warn('Failed to cache location:', error);
        }
      }

      /** Stop background location tracking. */
      async stopBackgroundLocationTracking(): Promise<void> {
        if (this.backgroundLocationWatchId !== null) {
          if (Capacitor.isNativePlatform()) {
            await Geolocation.clearWatch({ id: this.backgroundLocationWatchId });
          } else {
            clearInterval(parseInt(this.backgroundLocationWatchId));
          }
          this.backgroundLocationWatchId = null;
          console.log('Background location tracking stopped');
        }
      }

      /** Return the cached location. */
      getCachedLocation(): Position | null {
        return this.cachedLocation;
      }

      /** Fetch a fresh location and write it to the emergency document immediately. */
      async refreshEmergencyLocation(emergencyId: string): Promise<void> {
        try {
          const freshPosition = await this.getCurrentLocation();
          this.cachedLocation = freshPosition;
          this.cachedLocationTimestamp = Date.now();

          await this.updateEmergencyLocation(emergencyId, {
            latitude: freshPosition.coords.latitude,
            longitude: freshPosition.coords.longitude,
            accuracy: freshPosition.coords.accuracy
          });

          console.log('Emergency location refreshed');
        } catch (error) {
          console.warn('Could not refresh emergency location:', error);
        }
      }

      /**
       * Update emergency location in Firestore.
       */


  async updateEmergencyLocation(
    emergencyId: string,
    location: EmergencyLocation
  ): Promise<void> {
    try {
      const emergencyRef = doc(this.db, 'emergencies', emergencyId);

      const emergencySnap = await getDoc(emergencyRef);

      if (!emergencySnap.exists()) {
        console.warn('Emergency does not exist. Location update skipped.');
        return;
      }

      const emergencyData = emergencySnap.data() as EmergencyAlert;

      // Never update a resolved emergency.
      if (emergencyData.status === EmergencyStatusValues.RESOLVED) {
        console.log('Emergency is resolved. Location update skipped.');

        if (this.patientTrackingEmergencyId === emergencyId) {
          await this.stopPatientLocationTracking();
        }

        return;
      }

      await updateDoc(emergencyRef, { location });

      
        this.debouncedReverseGeocodeAndSave(
          emergencyId,
          location.latitude,
          location.longitude
        );
      

    } catch (error) {
      console.error('Error updating emergency location:', error);
    }
  }



      /**
       * Listen for emergency changes and private ETA updates.
       */
      listenForResponses(
        emergencyId: string,
        userId: string
      ): void {

        // Stop previous listeners before starting new ones.
        this.stopListeningForResponses();

        const emergencyRef = doc(this.db,'emergencies',emergencyId);
        const etaRef = doc(this.db,'emergencies',emergencyId,'eta','current');

        let previousBuddyResponses:
          | EmergencyAlert['buddyResponses']
          | undefined;

        let isFirstSnapshot = true;

        let latestEmergency: EmergencyAlertWithId | null = null;

        let latestETA: {
          distance?: number;
          estimatedArrival?: number;
        } = {};

        // Publish the combined primary responder and ETA information.
        const publishEmergencyResponse = (): void => {

          if (
            !latestEmergency ||
            latestEmergency.status !== EmergencyStatusValues.RESPONDING ||
            !latestEmergency.responderId
          ) {
            this.emergencyResponseSubject.next(null);
            return;
          }

          this.emergencyResponseSubject.next({
            responderId: latestEmergency.responderId,
            responderName: latestEmergency.responderName || 'A buddy',
            emergencyId: latestEmergency.id,
            location: latestEmergency.location,
            estimatedArrival: latestETA.estimatedArrival || 0,
            distance: latestETA.distance || 0
          });
        };

        // Listen to the main emergency document.
        this.emergencySnapshotUnsubscribe = onSnapshot(
          emergencyRef,

          async (docSnapshot) => {

            if (!docSnapshot.exists()) {
              return;
            }

            const data: EmergencyAlertWithId = {
              ...(docSnapshot.data() as EmergencyAlert),
              id: docSnapshot.id
            };

            latestEmergency = data;

            // Stop tracking and both listeners when resolved.
            if (data.status === EmergencyStatusValues.RESOLVED) {

              console.log(
                'Emergency resolved. Stopping all location tracking.'
              );

              await this.stopLocationTracking();

              this.userEmergencySubject.next(data);
              this.emergencyResponseSubject.next(null);

              this.stopListeningForResponses();

              return;
            }

            const currentResponses = data.buddyResponses || {};

            // Detect buddy response changes after the initial snapshot.
            if (!isFirstSnapshot) {

              Object.entries(currentResponses).forEach(
                ([buddyId, response]) => {

                  const previousResponse =
                    previousBuddyResponses?.[buddyId];

                  if (
                    previousResponse?.status === response.status
                  ) {
                    return;
                  }

                  if (
                    response.status === 'responded' ||
                    response.status === 'cannot_respond'
                  ) {
                    this.responderStatusSubject.next({
                      emergencyId: data.id,
                      responderId: buddyId,
                      responderName: response.name || 'A buddy',
                      status: response.status
                    });
                  }
                }
              );
            }

            previousBuddyResponses = currentResponses;
            isFirstSnapshot = false;

            // Combine the main emergency information with the latest ETA.
            publishEmergencyResponse();

            this.userEmergencySubject.next(data);
          },

          (error) => {
            console.error(
              'Error listening to emergency document:',
              error
            );
          }
        );

        // Listen separately to emergencies/{emergencyId}/eta/current.
        this.etaSnapshotUnsubscribe = onSnapshot(
          etaRef,

          (etaSnapshot) => {

            if (etaSnapshot.exists()) {

              const etaData = etaSnapshot.data();

              latestETA = {
                distance: etaData['distance'] ?? 0,
                estimatedArrival: etaData['estimatedArrival'] ?? 0
              };

            } else {

              latestETA = {};
            }

            // Refresh the response only if a primary responder is assigned.
            publishEmergencyResponse();

          },

          (error) => {
            console.error(
              'Error listening to private ETA document:',
              error
            );
          }
        );
      }


      /**
       * Stop listening to the active emergency document.
       */
      stopListeningForResponses(): void {
        if (this.emergencySnapshotUnsubscribe) {
          this.emergencySnapshotUnsubscribe();
          this.emergencySnapshotUnsubscribe = null;
        }

        if (this.etaSnapshotUnsubscribe) {
          this.etaSnapshotUnsubscribe();
          this.etaSnapshotUnsubscribe = null;
        }

        console.log(
          'Emergency and ETA listeners stopped.'
        );
      }

      /**
       * Respond to an emergency (for buddies / responders).
       *
       * If another buddy has already become the primary responder, this buddy's
       * response is recorded in `buddyResponses` for visibility, but the primary
       * responder fields (responderId/responderName/responderLocation/etc.) are
       * left untouched — first responder wins, so concurrent buddies don't
       * overwrite each other's acceptance.
       */

  
async respondToEmergency(
  emergencyId: string,
  responderId: string,
  responderName: string
): Promise<void> {

  try {
    const emergencyRef = doc(
      this.db,
      'emergencies',
      emergencyId
    );

    // GPS is optional. Accepting an emergency must not depend on it.
    let responderLocation: EmergencyLocation | null = null;

    try {
      const position = await this.getCurrentLocation();

      responderLocation = {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracy: position.coords.accuracy
      };

      console.log('Responder location obtained:', responderLocation);

    } catch (error) {
      console.warn(
        'Responder GPS unavailable. Continuing without location.',
        error
      );
    }

    // Atomically determine the primary responder.
    const result = await runTransaction(
      this.db,
      async (transaction) => {

        const emergencyDoc = await transaction.get(emergencyRef);

        if (!emergencyDoc.exists()) {
          throw new Error('Emergency alert not found.');
        }

        const emergencyData =
          emergencyDoc.data() as EmergencyAlert;

        // Prevent resolved emergencies from reopening.
        if (
          emergencyData.status === EmergencyStatusValues.RESOLVED
        ) {
          throw new Error(
            'This emergency has already been resolved.'
          );
        }

        if (
          emergencyData.status !== EmergencyStatusValues.ACTIVE &&
          emergencyData.status !== EmergencyStatusValues.RESPONDING
        ) {
          throw new Error(
            'This emergency is no longer available.'
          );
        }

        const timestamp = Timestamp.now();

        const hasPrimaryResponder =
          emergencyData.status === EmergencyStatusValues.RESPONDING &&
          !!emergencyData.responderId;

        // Another buddy is already the primary responder.
        // Record this buddy without replacing the primary responder.
        if (
          hasPrimaryResponder &&
          emergencyData.responderId !== responderId
        ) {

          transaction.update(emergencyRef, {
            [`buddyResponses.${responderId}`]: {
              status: 'responded',
              name: responderName,
              timestamp
            }
          });

          return {
            becamePrimaryResponder: false,
            distance: null as number | null,
            estimatedArrival: null as number | null
          };
        }

        // This buddy has already accepted.
        if (
          hasPrimaryResponder &&
          emergencyData.responderId === responderId
        ) {
          return {
            becamePrimaryResponder: false,
            distance: null as number | null,
            estimatedArrival: null as number | null
          };
        }

        // Calculate distance only when BOTH locations are available.
        let distance: number | null = null;
        let estimatedArrival: number | null = null;

        const patientLocation = emergencyData.location;

        if (
          responderLocation &&
          patientLocation &&
          Number.isFinite(patientLocation.latitude) &&
          Number.isFinite(patientLocation.longitude)
        ) {

          distance = this.calculateDistance(
            responderLocation.latitude,
            responderLocation.longitude,
            patientLocation.latitude,
            patientLocation.longitude
          );

          estimatedArrival = this.calculateETA(distance);

        } else {
          console.warn(
            'Distance and ETA unavailable because one or both locations are missing.'
          );
        }

        // First buddy to accept becomes the primary responder.
        const updateData: Record<string, any> = {
          status: EmergencyStatusValues.RESPONDING,

          responderId,
          responderName,

          responderLocation: responderLocation,

          responseTimestamp: timestamp,

          [`buddyResponses.${responderId}`]: {
            status: 'responded',
            name: responderName,
            timestamp
          }
        };

        // Save distance and ETA only when they can be calculated.
        if (
          distance !== null &&
          estimatedArrival !== null
        ) {
          updateData['distance'] =
            Math.round(distance * 100) / 100;

          updateData['estimatedArrival'] =
            estimatedArrival;
        }

        transaction.update(emergencyRef, updateData);

        return {
          becamePrimaryResponder: true,
          distance,
          estimatedArrival
        };
      }
    );

    // Save private ETA information only for the primary responder.
    if (result.becamePrimaryResponder) {

      const etaRef = doc(
        this.db,
        'emergencies',
        emergencyId,
        'eta',
        'current'
      );

      const etaData: Record<string, any> = {
        updatedAt: Timestamp.now()
      };

      if (responderLocation) {
        etaData['responderLocation'] = responderLocation;
      }

      if (
        result.distance !== null &&
        result.estimatedArrival !== null
      ) {
        etaData['distance'] =
          Math.round(result.distance * 100) / 100;

        etaData['estimatedArrival'] =
          result.estimatedArrival;
      }

      await setDoc(
        etaRef,
        etaData,
        { merge: true }
      );

      // Start live tracking only if the initial GPS location
      // was successfully obtained.
      if (responderLocation) {
        await this.startResponderLocationTracking(
          emergencyId,
          responderId
        );
      }

      console.log(
        `${responderName} is now the primary responder.`
      );

    } else {

      console.log(
        `${responderName} responded, but is not the primary responder.`
      );
    }

  } catch (error) {

    console.error(
      'Error responding to emergency:',
      error
    );

    throw error;
  }
}



      /** Track the responder's live location. */

  async startResponderLocationTracking(
    emergencyId: string,
    responderId: string
  ): Promise<void> {

    // Stop any previous responder watcher.
    await this.stopResponderLocationTracking();

    // Verify that this responder is still the primary responder.
    const emergency = await this.getEmergencyById(emergencyId);

    if (
      !emergency ||
      emergency.status === EmergencyStatusValues.RESOLVED ||
      emergency.responderId !== responderId
    ) {
      console.warn(
        'Responder tracking cannot start. Emergency is resolved or responder is no longer primary.'
      );
      return;
    }

    if (Capacitor.isNativePlatform()) {

      if (!Capacitor.isPluginAvailable('Geolocation')) {
        console.error('Geolocation is not available on this device');
        return;
      }

      try {
        const permission = await Geolocation.requestPermissions();

        if (permission.location !== 'granted') {
          console.warn('Responder location permission denied.');
          return;
        }

        const watchId = await Geolocation.watchPosition(
          {
            enableHighAccuracy: true,
            timeout: 10000,
            maximumAge: 5000
          },
          async (position) => {

            if (!position) return;

            await this.updateResponderLocation(
              emergencyId,
              responderId,
              {
                latitude: position.coords.latitude,
                longitude: position.coords.longitude,
                accuracy: position.coords.accuracy
              }
            );
          }
        );

        // Prevent a watcher from remaining active if the emergency
        // changed while the watcher was being initialized.
        const latestEmergency = await this.getEmergencyById(emergencyId);

        if (
          !latestEmergency ||
          latestEmergency.status === EmergencyStatusValues.RESOLVED ||
          latestEmergency.responderId !== responderId
        ) {
          await Geolocation.clearWatch({ id: watchId });
          return;
        }

        this.responderLocationWatchId = watchId;

        console.log('Native responder tracking started.');

      } catch (error) {
        console.error('Error starting responder location tracking:', error);
      }

    } else {

      if (!navigator.geolocation) {
        console.error('Geolocation is not supported by this browser');
        return;
      }

      const watchId = navigator.geolocation.watchPosition(

        async (position) => {

          await this.updateResponderLocation(
            emergencyId,
            responderId,
            {
              latitude: position.coords.latitude,
              longitude: position.coords.longitude,
              accuracy: position.coords.accuracy
            }
          );
        },

        (error) => {
          console.error('Responder location watcher error:', error);
        },

        {
          enableHighAccuracy: true,
          timeout: 30000,
          maximumAge: 5000
        }
      );

      const latestEmergency = await this.getEmergencyById(emergencyId);

  if (
    !latestEmergency ||
    latestEmergency.status === EmergencyStatusValues.RESOLVED ||
    latestEmergency.responderId !== responderId
  ) {
    navigator.geolocation.clearWatch(watchId);
    return;
  }

      this.responderLocationWatchId = watchId.toString();

      console.log('Web responder tracking started.');
    }
  }


  /** Write the responder's latest coordinates to the private ETA document. */

  async updateResponderLocation(
    emergencyId: string,
    responderId: string,
    location: EmergencyLocation
  ): Promise<void> {
    try {
      // Reference to the main emergency document.
      const emergencyRef = doc(
        this.db,
        'emergencies',
        emergencyId
      );

      // Verify that the emergency still exists.
      const emergencySnap = await getDoc(emergencyRef);

      if (!emergencySnap.exists()) {
        await this.stopResponderLocationTracking();
        return;
      }

      const emergencyData = emergencySnap.data() as EmergencyAlert;

      // Stop tracking if the emergency is resolved
      // or this responder is no longer the primary responder.
      if (
        emergencyData.status !== EmergencyStatusValues.RESPONDING ||
        emergencyData.responderId !== responderId
      ) {
        console.log(
          'Emergency is no longer responding or this responder is no longer primary. Stopping responder tracking.'
        );

        await this.stopResponderLocationTracking();
        return;
      }

      // Reference to emergencies/{emergencyId}/eta/current.
      const etaRef = doc(
        this.db,
        'emergencies',
        emergencyId,
        'eta',
        'current'
      );

      // Update only the responder's location and update timestamp.
      await setDoc(
        etaRef,
        {
          responderLocation: location,
          updatedAt: Timestamp.now()
        },
        { merge: true }
      );

      console.log(
        'Primary responder location updated in private ETA document.'
      );

    } catch (error) {
      console.error(
        'Error updating responder location:',
        error
      );
    }
  }

      /** Record that a buddy cannot respond. */
      async recordBuddyCannotRespond(
        emergencyId: string,
        buddyId: string,
        buddyName: string
      ): Promise<void> {
        try {
          const emergencyRef = doc(this.db, 'emergencies', emergencyId);
          await updateDoc(emergencyRef, {
            [`buddyResponses.${buddyId}`]: {
              status: 'cannot_respond',
              name: buddyName,
              timestamp: Timestamp.now()
            }
          });
          console.log(`Recorded cannot_respond for buddy ${buddyName} on emergency ${emergencyId}`);
        } catch (error) {
          console.error('Error recording buddy cannot respond:', error);
          throw error;
        }
      }

      /** Mark an emergency as resolved and stop all tracking. */
      async resolveEmergency(
        emergencyId: string,
        patientCondition?: string,
        resolvedBy?: string,
        resolvedByName?: string
      ): Promise<void> {
        try {
          const emergencyRef = doc(this.db, 'emergencies', emergencyId);

        const updateData: Partial<EmergencyAlert> = {
          status: EmergencyStatusValues.RESOLVED,
          resolvedAt: Timestamp.now()
        };

          if (patientCondition !== undefined) updateData.patientCondition = patientCondition;
          if (resolvedBy) updateData.resolvedBy = resolvedBy;
          if (resolvedByName) updateData.resolvedByName = resolvedByName;

          await updateDoc(emergencyRef, updateData);

          // Stop all patient and responder location tracking.

          await this.stopLocationTracking();

          this.stopListeningForResponses();

          // Clean up geocoding state.
          this.lastGeocodeTime.delete(emergencyId);

          console.log(
            'Emergency resolved. All location tracking stopped.'
          );

        } catch (error) {
          console.error('Error resolving emergency:', error);
          throw error;
        }
      }

      /** Observable stream of active emergencies where buddyId is listed. */
      getActiveEmergenciesForBuddy(buddyId: string): Observable<EmergencyAlert[]> {
        const emergenciesSubject = new BehaviorSubject<EmergencyAlert[]>([]);

        const q = query(
          collection(this.db, 'emergencies'),
          where('buddyIds', 'array-contains', buddyId),
          where('status', 'in', [EmergencyStatusValues.ACTIVE,EmergencyStatusValues.RESPONDING])
        );

        const unsubscribe = onSnapshot(
          q,

          (querySnapshot) => {

            const emergencies: EmergencyAlert[] = [];

            querySnapshot.forEach((d) => {

              const emergency: EmergencyAlert = {
                id: d.id,
                ...(d.data() as EmergencyAlert)
              };

              emergencies.push(emergency);
            });

            emergenciesSubject.next(emergencies);
          },

          (error) => {

            console.error(
              'Error listening for buddy emergencies:',
              error
            );

            emergenciesSubject.error(error);
          }
        );

        emergenciesSubject.subscribe({ error: () => unsubscribe() });

        return new Observable<EmergencyAlert[]>((subscriber) => {
          const innerSub = emergenciesSubject.subscribe(subscriber);
          return () => {
            innerSub.unsubscribe();
            unsubscribe();
          };
        });
      }

      /** Fetch emergencies for a buddy filtered by status. */
      async getBuddyEmergenciesByStatus(
        buddyId: string,
        statuses: EmergencyStatus[]
      ): Promise<EmergencyAlert[]> {
        try {
          const emergenciesRef = collection(this.db, 'emergencies');
          const q = query(
            emergenciesRef,
            where('buddyIds', 'array-contains', buddyId),
            where('status', 'in', statuses)
          );

          const snapshot = await getDocs(q);
          const emergencies: EmergencyAlert[] = [];

          snapshot.forEach((docSnap) => {
            emergencies.push({
              id: docSnap.id,
              ...(docSnap.data() as EmergencyAlert)
            });
          });

          return emergencies;
        } catch (error) {
          console.error('Error getting buddy emergencies by status:', error);
          return [];
        }}

      /** Fetch emergencies initiated by a user filtered by status. */
      async getUserEmergenciesByStatus(
        userId: string,
        statuses:EmergencyStatus[]
      ): Promise<EmergencyAlert[]> {
        try {
          const emergenciesRef = collection(this.db, 'emergencies');
          const q = query(
            emergenciesRef,
            where('userId', '==', userId),
            where('status', 'in', statuses)
          );
          const snapshot = await getDocs(q);
          const emergencies: EmergencyAlert[] = [];
          snapshot.forEach((docSnap) => {
            emergencies.push({
              id: docSnap.id,
              ...(docSnap.data() as EmergencyAlert)
            });
          });
          return emergencies;
        } catch (error) {
          console.error('Error getting user emergencies by status:', error);
          return [];
        }
      }

      /** Fetch a single emergency document by its ID. */
      async getEmergencyById(emergencyId: string): Promise<EmergencyAlert | null> {
        try {
          const docRef = doc(this.db, 'emergencies', emergencyId);
          const docSnap = await getDoc(docRef);
          if (docSnap.exists()) {
                  const emergency: EmergencyAlert = {
            id: docSnap.id,
            ...(docSnap.data() as EmergencyAlert)
          };

          return emergency;
          }
          return null;
        } catch (error) {
          console.error('Error getting emergency by ID:', error);
          throw error;
        }
      }

      private debouncedReverseGeocodeAndSave(
        emergencyId: string,
        latitude: number,
        longitude: number
      ): void {

        if (
          !Number.isFinite(latitude) ||
          !Number.isFinite(longitude) ||
          latitude < -90 ||
          latitude > 90 ||
          longitude < -180 ||
          longitude > 180 ||
          (latitude === 0 && longitude === 0)
        ) {
          console.warn('Invalid coordinates. Reverse geocoding skipped.');
          return;
        }

        const now = Date.now();

        const lastTime =
          this.lastGeocodeTime.get(emergencyId) || 0;

        if (now - lastTime < this.GEOCODE_DEBOUNCE_MS) {
          console.log('Geocode debounced for emergency:', emergencyId);
          return;
        }

        this.lastGeocodeTime.set(emergencyId, now);

        void this.reverseGeocodeAndSave(
          emergencyId,
          latitude,
          longitude
        );
      }


      private async reverseGeocodeAndSave(
        emergencyId: string,
        latitude: number,
        longitude: number,
        attempt: number = 1
      ): Promise<void> {
        try {
          const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${latitude}&lon=${longitude}`;
          const response = await fetch(url);

          if (!response.ok) {
            throw new Error(`Reverse geocode HTTP ${response.status}`);
          }

          const data = await response.json();
          const displayAddress =
            data?.display_name || `${latitude.toFixed(6)}, ${longitude.toFixed(6)}`;

          const emergencyRef = doc(this.db, 'emergencies', emergencyId);
          await updateDoc(emergencyRef, { displayAddress });

          console.log('Display address saved:', displayAddress);
        } catch (error) {
          console.warn(`Reverse geocoding failed (attempt ${attempt}):`, error);

          if (attempt === 1) {
            console.log('Retrying reverse geocode in 10 s...');
            setTimeout(
              () => this.reverseGeocodeAndSave(emergencyId, latitude, longitude, 2),
              10_000
            );
          }
        }
      }

      private calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
        const R = 6371;
        const dLat = this.toRadians(lat2 - lat1);
        const dLon = this.toRadians(lon2 - lon1);
        const a =
          Math.sin(dLat / 2) * Math.sin(dLat / 2) +
          Math.cos(this.toRadians(lat1)) *
            Math.cos(this.toRadians(lat2)) *
            Math.sin(dLon / 2) *
            Math.sin(dLon / 2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        return R * c;
      }

      private calculateETA(distanceKm: number): number {
        const averageSpeed = 30;
        const timeHours = distanceKm / averageSpeed;
        const timeMinutes = Math.round(timeHours * 60);
        return Math.max(timeMinutes, 2);
      }

      private toRadians(degrees: number): number {
        return degrees * (Math.PI / 180);
      }

      async announceResponderAction(
      responderName: string,
      action: 'responded' | 'declined' | 'resolved'
    ): Promise<void> {
      const name = responderName?.trim() || 'A responder';

      let message: string;

      switch (action) {
        case 'responded':
          message = `${name} has responded to the emergency.`;
          break;

        case 'declined':
          message = `${name} has declined the emergency alert.`;
          break;

        case 'resolved':
          message = `${name} has marked the emergency as resolved.`;
          break;
      }

      await this.speakResponderStatus(message);
    }


    private async speakResponderStatus(
      text: string
    ): Promise<void> {
      try {
        if (!text?.trim()) {
          return;
        }

        if (Capacitor.isNativePlatform()) {
          await TextToSpeech.speak({
            text,
            lang: 'en-US',
            rate: 0.9,
            pitch: 1,
            volume: 1,
            category: 'playback',
            queueStrategy: 0
          });

          return;
        }

        if (
          typeof window === 'undefined' ||
          !('speechSynthesis' in window) ||
          typeof SpeechSynthesisUtterance === 'undefined'
        ) {
          return;
        }

        const utterance =
          new SpeechSynthesisUtterance(text);

        utterance.lang = 'en-US';
        utterance.rate = 0.9;
        utterance.volume = 1;
        utterance.pitch = 1;

        window.speechSynthesis.speak(utterance);

      } catch (error) {
        console.error(
          'Responder status TTS failed:',
          error
        );
      }
    }

    private responderStatusSubject =
      new BehaviorSubject<{
        emergencyId: string;
        responderId: string;
        responderName: string;
        status: 'responded' | 'cannot_respond';
      } | null>(null);

    responderStatus$ =
      this.responderStatusSubject.asObservable();



    }