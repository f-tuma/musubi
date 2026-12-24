/**
 * Lets the API end what it still holds open for an account when a proof of its
 * address has ended the account's earlier access, without this package
 * depending on the API. Runs after the proof has committed; it returns at once
 * and does not throw.
 */
type AddressProofObserver = (userID: string) => void;

let observer: AddressProofObserver | undefined;

export function observeAddressProof(next: AddressProofObserver) {
  observer = next;
}

export const addressProofObserver = (): AddressProofObserver | undefined => observer;
