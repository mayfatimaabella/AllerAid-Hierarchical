
import {
  Component,
  Input,
  Output,
  EventEmitter,
  OnInit,
  NgZone,
  ChangeDetectorRef
} from '@angular/core';

import {
  IonicModule,
  ModalController,
  ToastController
} from '@ionic/angular';

import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';

@Component({
  selector: 'app-edit-allergies-modal',
  templateUrl: './edit-allergies-modal.component.html',
  styleUrls: ['./edit-allergies-modal.component.scss'],
  standalone: true,
  imports: [IonicModule, CommonModule, FormsModule]
})
export class EditAllergiesModalComponent implements OnInit {

  @Input() mode: 'add' | 'edit' = 'edit';
  @Input() allergyOptions: any[] = [];

  @Output() refresh = new EventEmitter<(freshOptions: any[]) => void>();

  showRefreshHint = false;

  private originalState: string = '';
  private readonly HINT_KEY = 'allergy_refresh_hint_seen';

  constructor(
    private modalCtrl: ModalController,
    private toastCtrl: ToastController,
    private ngZone: NgZone,
    private cdr: ChangeDetectorRef
  ) {}

  ngOnInit() {

    // Clone input to avoid directly modifying parent data
    if (this.allergyOptions && this.allergyOptions.length > 0) {
      this.allergyOptions = JSON.parse(
        JSON.stringify(this.allergyOptions)
      );
    }

    // Store original state including severity
    this.originalState = this.getCurrentState();

    // Show hint only if user hasn't seen it before
    this.showRefreshHint = !localStorage.getItem(this.HINT_KEY);
  }

  // Get current allergy state for change detection
  private getCurrentState(): string {

    return JSON.stringify(
      this.allergyOptions.map(a => ({
        name: a.name,
        checked: !!a.checked,
        value: a.value || '',
        severity: a.severity || ''
      }))
    );
  }

  // Select allergy severity
  selectSeverity(
    allergy: any,
    severity: 'mild' | 'moderate' | 'severe' | 'life-threatening'
  ) {

    allergy.severity = severity;

    this.cdr.detectChanges();
  }

  // Handle checking and unchecking allergies
  onAllergyToggle(allergy: any) {

    if (!allergy.checked) {

      // Clear severity when allergy is unchecked
      allergy.severity = null;
    }
  }

  // Dismiss refresh hint
  dismissHint() {

    this.showRefreshHint = false;

    localStorage.setItem(this.HINT_KEY, 'true');
  }

  // Pull to refresh
  async onRefresh(event: any) {

    this.dismissHint();

    try {

      await new Promise<void>((resolve) => {

        this.refresh.emit((freshOptions: any[]) => {

          this.allergyOptions = JSON.parse(
            JSON.stringify(freshOptions)
          );

          // Update original state after refreshing
          this.originalState = this.getCurrentState();

          this.cdr.detectChanges();

          resolve();
        });

        // Fallback if parent never calls back
        setTimeout(resolve, 3000);

      });

    } finally {

      event.target.complete();

    }
  }

  // Save allergy changes
  async onSave() {

    // Validate custom allergy input
    const invalidInput = this.allergyOptions.find(a =>
      a.checked &&
      a.hasInput &&
      !String(a.value || '').trim()
    );

    if (invalidInput) {

      const toast = await this.toastCtrl.create({
        message: `Please specify ${invalidInput.label}`,
        duration: 2000,
        position: 'bottom',
        color: 'warning',
        icon: 'alert-circle-outline'
      });

      await toast.present();

      return;
    }

    // Validate severity for checked allergies
    const missingSeverity = this.allergyOptions.find(a =>
      a.checked && !a.severity
    );

    if (missingSeverity) {

      const toast = await this.toastCtrl.create({
        message: `Please select the severity for ${missingSeverity.label}`,
        duration: 2500,
        position: 'bottom',
        color: 'warning',
        icon: 'alert-circle-outline'
      });

      await toast.present();

      return;
    }

    // Compare current state including severity
    const currentState = this.getCurrentState();

    const hasChanges = this.originalState !== currentState;

    if (!hasChanges) {

      const toast = await this.toastCtrl.create({
        message: 'No changes made',
        duration: 2000,
        position: 'bottom',
        color: 'medium',
        icon: 'information-circle-outline'
      });

      await toast.present();

      await this.modalCtrl.dismiss();

      return;
    }

    // Clone updated allergy options
    const clonedOptions = JSON.parse(
      JSON.stringify(this.allergyOptions)
    );

    // Success notification
    const toast = await this.toastCtrl.create({
      message: 'Allergies updated successfully!',
      duration: 2000,
      position: 'bottom',
      color: 'success',
      icon: 'checkmark-circle-outline'
    });

    await toast.present();

    // Return updated allergy options to parent component
    await this.modalCtrl.dismiss({
      refresh: true,
      saved: true,
      allergyOptions: clonedOptions
    });
  }

  // Close modal without saving
  async onClose() {

    try {

      await this.ngZone.run(() => this.modalCtrl.dismiss());

    } catch (error) {

      console.error('Error dismissing modal:', error);

      this.ngZone.run(() =>
        this.modalCtrl.dismiss().catch(() => {})
      );
    }
  }

}
