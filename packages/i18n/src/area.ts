/** One file of `locales/<language>`: nested objects with texts at the ends. */
export type TextTree = { readonly [key: string]: string | TextTree };

/** One file of texts. `Texts` holds each key with the values it takes, for the types only. */
export type Area<Texts> = { readonly name: string; readonly source: TextTree; readonly texts?: Texts };

export const area = <Texts>(name: string, source: TextTree): Area<Texts> => ({ name, source });
