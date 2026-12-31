import { colors, fonts, styles } from "@/constants/theme";
import { useServer } from "@/contexts/ServerContext";
import { useRouter } from "expo-router";
import { useRef, useState } from "react";
import { View, Text, TextInput, Alert, KeyboardAvoidingView, Platform, ScrollView } from "react-native";
import { Btn } from "@/components/ui/Btn";
import { success, warn } from "@/lib/haptics";
import SocialAuthButtons from "@/components/auth/SocialAuthButtons";
import { userFacingError } from "@/lib/network";
import { takePendingInviteHref } from "@/lib/pendingInvite";
import { isAwaitingConfirmation } from "@/lib/emailVerification";


export default function SignUp() {
  const { authClient } = useServer();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  const [isLoading, setIsLoading] = useState(false);
  const [nameError, setNameError] = useState("");
  const [emailError, setEmailError] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [confirmPasswordError, setConfirmPasswordError] = useState("");

  const emailRef = useRef<TextInput>(null);
  const passwordRef = useRef<TextInput>(null);
  const confirmPasswordRef = useRef<TextInput>(null);

  const router = useRouter();

  const handleSignUp = async () => {
    const isValidEmail = (email: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    const validEmail = isValidEmail(email);
    const hasName = name.length >= 2;
    const strongPassword = password.length >= 8;
    const passwordMatching = password === confirmPassword;

    if (!hasName) setNameError("The name has to be at least two characters long...");
    else setNameError("");

    if (!validEmail) setEmailError("Email is invalid, please check...");
    else setEmailError("");

    if (!strongPassword) setPasswordError("password has to be at lease 8 characters long...");
    else setPasswordError("");

    if (!passwordMatching) setConfirmPasswordError("The passwords are not matching...");
    else setConfirmPasswordError("");

    if (hasName && validEmail && strongPassword && passwordMatching) {
      setIsLoading(true);
      try {
        const result = await authClient.signUp.email({ email, password, name });
        if (result.error) {
          setIsLoading(false);
          warn();
          Alert.alert("Sign Up Failed", userFacingError(result.error));
        } else if (isAwaitingConfirmation(result.data)) {
          setIsLoading(false);
          success();
          Alert.alert(
            "Check your email",
            `Your account is created. Confirm ${email.trim().toLowerCase()} with the link we sent, then sign in — it expires in an hour.`,
          );
          router.replace("/(auth)/sign-in");
        } else {
          success();
          router.replace(await takePendingInviteHref() ?? "/(tabs)");
        }
      } catch (e: any) {
        setIsLoading(false);
        warn();
        Alert.alert("Sign Up Failed", userFacingError(e));
      }
    }
  };

  return (
    <View style={styles.screen}>
      {/* Android's adjustResize follows rotation; KAV height caches the first window height. */}
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
        <ScrollView
          contentContainerStyle={{ flexGrow: 1, justifyContent: "space-between" }}
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          keyboardShouldPersistTaps="handled"
        >
          <View style={[{ gap: 28 }, styles.container]}>
            <View>
              <Text style={{ color: colors.textSecondary }}>Create account · 1 of 3</Text>
              <Text style={{ color: colors.textPrimary, fontFamily: fonts.display, fontSize: 28 }}>
                Begin simply
              </Text>
              <Text style={{ color: colors.textSecondary, fontFamily: fonts.sans, fontSize: 16 }}>
                Your email and a passphrase. That is all.
              </Text>
            </View>
            {/* Social sign-in doubles as sign-up, so make that explicit on the
                dedicated sign-up screen before the email form. */}
            <SocialAuthButtons separatorLabel="or simply, with email" />
            <View style={{ gap: 16 }}>
              <View style={{ borderBottomWidth: 1, borderColor: colors.borderSubtle }}>
                <Text style={{ color: colors.textSecondary, fontSize: 12 }}>NAME</Text>
                <TextInput
                  value={name}
                  onChangeText={setName}
                  placeholder="John Anon"
                  placeholderTextColor={colors.textSecondary}
                  style={styles.textInput}
                  autoCapitalize="words"
                  autoCorrect={false}
                  textContentType="name"
                  autoComplete="name"
                  accessibilityLabel="Name"
                  returnKeyType="next"
                  onSubmitEditing={() => emailRef.current?.focus()}
                />
                {nameError ? <Text style={styles.errorText}>{nameError}</Text> : null}
              </View>
              <View style={{ borderBottomWidth: 1, borderColor: colors.borderSubtle }}>
                <Text style={{ color: colors.textSecondary, fontSize: 12 }}>EMAIL</Text>
                <TextInput
                  ref={emailRef}
                  value={email}
                  onChangeText={setEmail}
                  placeholder="you@example.com"
                  placeholderTextColor={colors.textSecondary}
                  style={styles.textInput}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType="emailAddress"
                  autoComplete="email"
                  accessibilityLabel="Email"
                  returnKeyType="next"
                  onSubmitEditing={() => passwordRef.current?.focus()}
                />
                {emailError ? <Text style={styles.errorText}>{emailError}</Text> : null}
              </View>
              <View style={{ borderBottomWidth: 1, borderColor: colors.borderSubtle }}>
                <Text style={{ color: colors.textSecondary, fontSize: 12 }}>PASSPHRASE</Text>
                <TextInput
                  ref={passwordRef}
                  value={password}
                  onChangeText={setPassword}
                  secureTextEntry={true}
                  placeholder="At least 8 characters"
                  placeholderTextColor={colors.textSecondary}
                  style={styles.textInput}
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType="newPassword"
                  autoComplete="new-password"
                  accessibilityLabel="Passphrase"
                  returnKeyType="next"
                  onSubmitEditing={() => confirmPasswordRef.current?.focus()}
                />
                {passwordError ? <Text style={styles.errorText}>{passwordError}</Text> : null}
              </View>
              <View style={{ borderBottomWidth: 1, borderColor: colors.borderSubtle }}>
                <Text style={{ color: colors.textSecondary, fontSize: 12 }}>CONFIRM PASSPHRASE</Text>
                <TextInput
                  ref={confirmPasswordRef}
                  value={confirmPassword}
                  onChangeText={setConfirmPassword}
                  secureTextEntry={true}
                  placeholder="..."
                  placeholderTextColor={colors.textSecondary}
                  style={styles.textInput}
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType="newPassword"
                  autoComplete="new-password"
                  accessibilityLabel="Confirm passphrase"
                  returnKeyType="done"
                  onSubmitEditing={handleSignUp}
                />
                {confirmPasswordError ? <Text style={styles.errorText}>{confirmPasswordError}</Text> : null}
              </View>
            </View>
          </View>
          <View style={styles.modalButtonsColumn}>
            <Btn
              label="Continue"
              loading={isLoading}
              onPress={handleSignUp}
            />
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}
