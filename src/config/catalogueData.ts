import { CatalogueImportItem } from '../types/index.ts';

export const MASTER_CATALOGUE_SHEET_IMAGE = '/assets/aistudio/image_874cc0ad.png';

export const AUTHORITATIVE_CATALOGUE: CatalogueImportItem[] = [
  {
    reference: 'A1288900A01001',
    denomination: 'BEZEL LHD DRIVER SIDE',
    color: 'COSMIC BLUE',
    imageUrl: '/assets/aistudio/image_acef2c29.png',
  },
  {
    reference: 'A1289200A01001',
    denomination: 'BEZEL LHD PASSENGER SIDE',
    color: 'COSMIC BLUE',
    imageUrl: '/assets/aistudio/image_27be0ec1.png',
  },
  {
    reference: 'A1288900A01101',
    denomination: 'BEZEL LHD DRIVER SIDE',
    color: 'MISTRAL',
    imageUrl: '/assets/aistudio/image_841e4e9e.png',
  },
  {
    reference: 'A1289200A01101',
    denomination: 'BEZEL LHD PASSENGER SIDE',
    color: 'MISTRAL',
    imageUrl: '/assets/aistudio/image_b3f1f4d4.png',
  },
  {
    reference: 'A1288900A00101',
    denomination: 'BEZEL LHD DRIVER SIDE',
    color: 'TITAN BLACK',
    imageUrl: '/assets/aistudio/image_559911b8.png',
  },
  {
    reference: 'A1289200A00101',
    denomination: 'BEZEL LHD PASSENGER SIDE',
    color: 'TITAN BLACK',
    imageUrl: '/assets/aistudio/image_70ec7f7c.png',
  },
  {
    reference: 'A1290000A01001',
    denomination: 'BEZEL RHD DRIVER SIDE',
    color: 'COSMIC BLUE',
    imageUrl: '/assets/aistudio/image_ba115e0d.png',
  },
  {
    reference: 'A1289700A01001',
    denomination: 'BEZEL RHD PASSENGER SIDE',
    color: 'COSMIC BLUE',
    imageUrl: '/assets/aistudio/image_35d6792c.png',
  },
  {
    reference: 'A1290000A01101',
    denomination: 'BEZEL RHD DRIVER SIDE',
    color: 'MISTRAL',
    imageUrl: '/assets/aistudio/image_f07c2f2a.png',
  },
  {
    reference: 'A1289700A01101',
    denomination: 'BEZEL RHD PASSENGER SIDE',
    color: 'MISTRAL',
    imageUrl: '/assets/aistudio/image_252742cc.png',
  },
  {
    reference: 'A1290000A00101',
    denomination: 'BEZEL RHD DRIVER SIDE',
    color: 'TITAN BLACK',
    imageUrl: '/assets/aistudio/image_1ad67af4.png',
  },
  {
    reference: 'A1289700A00101',
    denomination: 'BEZEL RHD PASSENGER SIDE',
    color: 'TITAN BLACK',
    imageUrl: '/assets/aistudio/image_27d89d76.png',
  },
];

export interface CanonicalPlasticPartSeed {
  code: string;
  name: string;
  driveConfig: 'LHD' | 'RHD';
  side: 'DRIVER' | 'PASSENGER';
}

export const CANONICAL_PLASTIC_PARTS: CanonicalPlasticPartSeed[] = [
  {
    code: 'PLASTIC-DRIVER-LHD',
    name: 'Driver LHD',
    driveConfig: 'LHD',
    side: 'DRIVER',
  },
  {
    code: 'PLASTIC-DRIVER-RHD',
    name: 'Driver RHD',
    driveConfig: 'RHD',
    side: 'DRIVER',
  },
  {
    code: 'PLASTIC-PASSENGER-LHD',
    name: 'Passenger LHD',
    driveConfig: 'LHD',
    side: 'PASSENGER',
  },
  {
    code: 'PLASTIC-PASSENGER-RHD',
    name: 'Passenger RHD',
    driveConfig: 'RHD',
    side: 'PASSENGER',
  },
];

