import { Component, Input, Output, EventEmitter, OnInit } from '@angular/core';

import { CommonModule } from '@angular/common';
import { IonicModule } from '@ionic/angular';
import { ProfileDetailService } from 'src/app/core';

@Component({
  selector: 'app-buddy-details-modal',
  standalone: true,
  imports: [CommonModule, IonicModule],
  templateUrl: './buddy-details-modal.component.html',
  styleUrls: ['./buddy-details-modal.component.scss']
})
export class BuddyDetailsModalComponent implements OnInit {
  @Input() buddy: any;
  @Output() closeDetails = new EventEmitter<void>();

  displayedContact = '';
  contactAutoPopulated = false;
  isLoadingContact = false;

  constructor(private profileDetailsService: ProfileDetailService) {}

  async ngOnInit() {
    if (this.buddy) {
      if (this.buddy.connectedUserId && !this.buddy.contactNumber && !this.buddy.contact) {
        await this.populateBuddyProfileContact();
      } else {
        this.displayedContact = this.buddy.contactNumber || this.buddy.contact || '';
      }
    }
  }

  async populateBuddyProfileContact() {
    try {
      this.isLoadingContact = true;
      const buddyProfileDetails = await this.profileDetailsService.getUserProfileDetails(this.buddy.connectedUserId);
      
      if (buddyProfileDetails?.phone) {
        this.displayedContact = buddyProfileDetails.phone;
        this.contactAutoPopulated = true;
      }
    } catch (error) {
      console.error('Error fetching buddy profile contact:', error);
    } finally {
      this.isLoadingContact = false;
    }
  }

  callBuddy() {
    const phoneNumber = this.displayedContact || this.buddy.contactNumber || this.buddy.contact;
    if (phoneNumber) {
      const cleanNumber = phoneNumber.replace(/[^\d+]/g, '');
      window.open(`tel:${cleanNumber}`, '_system');
    }
  }

  messageBuddy() {
    const phoneNumber = this.displayedContact || this.buddy.contactNumber || this.buddy.contact;
    if (phoneNumber) {
      const cleanNumber = phoneNumber.replace(/[^\d+]/g, '');
      window.open(`sms:${cleanNumber}`, '_system');
    }
  }
}
