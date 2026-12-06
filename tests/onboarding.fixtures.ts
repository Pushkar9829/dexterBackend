// Shared onboarding fixtures (not a test file).

/** A complete master-franchise form (fields the v2 master wizard collects; mandatory ones per sections A-I). */
export const MASTER_FORM = {
  franchiseCategory: 'Master Franchise',
  projectType: 'WLA Franchise Model',
  // A
  franchiseName: 'Doab Network Partners',
  territoryType: 'District',
  state: 'Uttar Pradesh',
  district: 'Meerut',
  proposedOperationalTerritory: 'Meerut + Baghpat districts',
  applicationSource: 'Direct',
  referredBy: '',
  // B
  applicantType: 'Private Limited',
  legalBusinessName: 'Doab Network Partners Pvt Ltd',
  businessTypeNature: 'Financial services',
  pan: 'ABCDE1234F',
  gstin: '',
  businessEmail: 'contact@doabnetwork.example.com',
  businessMobile: '9876501234',
  // C
  applicantAuthorizedPersonName: 'Sunil Tyagi',
  personalMobile: '9876505678',
  personalEmail: '',
  // D
  registeredPermanentAddress: '14 Garh Road, Meerut',
  commSameAsPermanent: 'Yes',
  communicationAddress: '',
  cityDistrict: 'Meerut',
  addressState: 'Uttar Pradesh',
  pinCode: '250002',
  // E
  officeOwnership: 'Owned',
  officeAddress: '14 Garh Road, Meerut',
  investmentCapacity: 'Rs 25L - Rs 50L',
  existingBusinessOccupation: 'Banking correspondent',
  // G
  bankName: 'HDFC Bank',
  branchName: 'Meerut Cantt',
  beneficiaryName: 'Doab Network Partners Pvt Ltd',
  bankAccountNumber: '50100012345678',
  confirmBankAccountNumber: '50100012345678',
  ifscCode: 'HDFC0001234',
  accountType: 'Current',
  // I
  declarationInfoAccuracy: true,
  declarationKycConsent: true,
  agreementTermsAccepted: true,
  declarationPlace: 'Meerut',
  declarationDate: '2026-12-01',
  signatoryName: 'Sunil Tyagi',
  // unit-form fields stay empty on a master application
  siteName: '',
  contactNumber: '',
  email: '',
  city: '',
}

/** Unit (Franchise) form step 1 fields the submit check requires (Sumit's STEP1_REQUIRED + applicant photograph). */
export const UNIT_STEP1 = {
  circle: 'UP East',
  district: 'Agra',
  pinCode: '282001',
  landmark: 'Near Clock Tower',
  rbiCategory: 'Tier 3',
  siteAddress: 'Shop 4, Fatehabad Road, Agra',
  latitude: '27.1767',
  longitude: '78.0081',
  siteType: 'Full Shop',
  tisType: 'Full TIS',
  projectType: 'WLA Franchise Model',
  businessType: 'Proprietorship',
  plan: 'Topaz',
  applicantPhoto: { name: 'applicant.jpg', size: 120_000 },
  nearbyAtmAvailable: 'No',
  noNearbyAtmConfirmed: true,
}
