import type { RewardRule } from './rewards.js';

export type Customer = {
  id: string;
  customerKey?: string;
  sources?: ('website' | 'pos')[];
  fullName: string;
  phone: string;
  email: string;
  dateOfBirth: string;
  birthdayOffersOptIn: boolean;
  address?: string;
  rewardRule?: RewardRule;
  coinBalance?: number;
  missingRateBills?: string[];
};

// Date-only values stay in YYYY-MM-DD form; birthdays must not shift with time zones.
// Formatters are built once: building one per customer took half a second on a list of 1,600.
const shopDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
const birthDay = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
export function shopDate(now = new Date()) {
  const parts = shopDay.formatToParts(now);
  return ['year', 'month', 'day'].map(type => parts.find(part => part.type === type)!.value).join('-');
}

export function validBirthDate(value: unknown, today = shopDate()): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '1900-01-01' || value > today) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function displayBirthDate(value: string) {
  return validBirthDate(value) ? birthDay.format(new Date(`${value}T00:00:00Z`)) : '—';
}

export type CustomerSort = 'name' | 'coins';
export type CustomerFilter = { sort?: CustomerSort; missingRate?: boolean; query?: string; source?: 'all' | 'website' | 'pos'; birthday?: 'all' | 'today' | 'month' };

/** The Customers screen's search and filters. The server applies them, so they cover every customer, not one page. */
export function matchesCustomer(customer: Customer, filter: CustomerFilter, today = shopDate()) {
  const { query = '', source = 'all', birthday = 'all' } = filter, born = customer.dateOfBirth;
  return (source === 'all' || Boolean(customer.sources?.includes(source))) &&
    `${customer.fullName} ${customer.phone} ${customer.email} ${displayBirthDate(born)} ${born}`.toLowerCase().includes(query.toLowerCase()) &&
    (birthday === 'all' || (birthday === 'today' ? born.slice(5) === today.slice(5) : born.slice(5, 7) === today.slice(5, 7)));
}

// Indian local mobile numbers use +91; international numbers include their country code.
export function mobileNumber(value: string) {
  const trimmed = value.trim();
  if (!/^\+?[\d\s()-]+$/.test(trimmed)) return '';
  const digits = trimmed.replace(/\D/g, '');
  if (/^[6-9]\d{9}$/.test(digits)) return `91${digits}`;
  return /^[1-9]\d{10,14}$/.test(digits) ? digits : '';
}

export function customerDetailsError(phone: string, dateOfBirth: string) {
  if (phone.trim() && !mobileNumber(phone)) return 'Enter a valid mobile number, including the country code for numbers outside India.';
  if (phone.trim() && !dateOfBirth) return 'Enter the customer’s date of birth when adding a mobile number.';
  if (dateOfBirth && !validBirthDate(dateOfBirth)) return 'Enter a valid date of birth from 1900 to today.';
  if (dateOfBirth && !phone.trim()) return 'Enter a mobile number to save the customer’s date of birth.';
  return '';
}

export function billingCustomerError(name: string, phone: string, birthDate = '', birthdayOffers = false) {
  if (!name.trim()) return 'Enter the customer name.';
  if (!mobileNumber(phone)) return 'Enter a valid mobile number.';
  if (birthDate || birthdayOffers) return customerDetailsError(phone, birthDate);
  return '';
}
