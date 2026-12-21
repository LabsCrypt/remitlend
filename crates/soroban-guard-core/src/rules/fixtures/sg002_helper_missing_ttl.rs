#[contractimpl]
impl Contract {
    fn read_score(env: &Env, key: &u32) -> u32 {
        env.storage().persistent().get(key).unwrap_or(0)
    }

    pub fn get_score(env: Env) -> u32 {
        Self::read_score(&env, &1u32)
    }
}
